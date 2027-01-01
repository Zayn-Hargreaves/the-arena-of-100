// ============================================================
// Question Service - Question Management Logic
// ============================================================

import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";
import { CreateQuestionDto } from "./dto/create-question.dto";
import { UpdateQuestionDto } from "./dto/update-question.dto";
import {
  GetQuestionsDto,
  QuestionDifficulty,
  QuestionCategory,
} from "./dto/get-questions.dto";
import {
  Prisma,
  Question as PrismaQuestion,
  QuestionCategory as PrismaQuestionCategory,
} from "@prisma/client";
import { Question } from "./entities/question.entity";
import { QuestionResponseDto } from "./dto/question-response.dto";
import { BulkImportDto } from "./dto/bulk-import.dto";

const VALID_PRISMA_QUESTION_CATEGORIES: ReadonlySet<string> = new Set(
  Object.values(PrismaQuestionCategory),
);

@Injectable()
export class QuestionService {
  private readonly MAX_LIMIT = 100;
  private readonly STATS_DECIMAL_PRECISION = 4;

  constructor(private readonly prisma: PrismaService) {}

  private roundToStatsPrecision(value: number): number {
    const multiplier = 10 ** this.STATS_DECIMAL_PRECISION;
    return Math.round(value * multiplier) / multiplier;
  }

  private mapPrismaQuestionToQuestion(
    prismaQuestion: PrismaQuestion,
  ): Question {
    return {
      id: prismaQuestion.id,
      createdAt: prismaQuestion.createdAt,
      updatedAt: prismaQuestion.updatedAt,
      content: prismaQuestion.content,
      options: prismaQuestion.options,
      difficulty: prismaQuestion.difficulty as QuestionDifficulty,
      correctAnswer: prismaQuestion.correctAnswer,
      ...(prismaQuestion.explanation !== undefined
        ? { explanation: prismaQuestion.explanation }
        : {}),
      active: prismaQuestion.active,
      category: prismaQuestion.category as QuestionCategory,
    };
  }

  async create(createQuestionDto: CreateQuestionDto): Promise<Question> {
    const question = await this.prisma.question.create({
      data: {
        content: createQuestionDto.content,
        options: createQuestionDto.options,
        correctAnswer: createQuestionDto.correctAnswer,
        difficulty: createQuestionDto.difficulty,
        category: createQuestionDto.category,
        active: createQuestionDto.active ?? true,
      },
    });

    return this.mapPrismaQuestionToQuestion(question);
  }

  async findAll(query: GetQuestionsDto): Promise<QuestionResponseDto> {
    const {
      page = 1,
      limit = 20,
      difficulty,
      category,
      search,
      active,
    } = query;
    const cappedLimit = Math.min(limit, this.MAX_LIMIT);
    const skip = (page - 1) * cappedLimit;

    const where: Prisma.QuestionWhereInput = {};

    if (difficulty) {
      where.difficulty = difficulty;
    }

    if (category) {
      where.category = category;
    }

    if (active !== undefined) {
      where.active = active;
    }

    if (search) {
      where.content = {
        contains: search,
        mode: "insensitive",
      };
    }

    const [data, total] = await Promise.all([
      this.prisma.question.findMany({
        where,
        skip,
        take: cappedLimit,
        orderBy: { createdAt: "desc" },
      }),
      this.prisma.question.count({ where }),
    ]);

    const mappedData = data.map((question) =>
      this.mapPrismaQuestionToQuestion(question),
    );

    return {
      data: mappedData,
      meta: {
        total,
        page,
        limit: cappedLimit,
        totalPages: Math.ceil(total / cappedLimit),
      },
    };
  }

  async findOne(id: string): Promise<Question> {
    const question = await this.prisma.question.findUnique({
      where: { id },
    });

    if (!question) {
      throw new NotFoundException(`Question with ID ${id} not found`);
    }

    return this.mapPrismaQuestionToQuestion(question);
  }
  private handlePrismaNotFound(error: unknown, id: string): never {
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2025"
    ) {
      throw new NotFoundException(`Question with ID ${id} not found`);
    }
    throw error;
  }

  async update(
    id: string,
    updateQuestionDto: UpdateQuestionDto,
  ): Promise<Question> {
    // Additional validation for partial updates:
    // When correctAnswer is provided but options is not, we need to ensure
    // the new correctAnswer exists in the existing question's options
    if (
      updateQuestionDto.correctAnswer !== undefined &&
      updateQuestionDto.options === undefined
    ) {
      const existingQuestion = await this.prisma.question.findUnique({
        where: { id },
      });

      if (!existingQuestion) {
        throw new NotFoundException(`Question with ID ${id} not found`);
      }

      if (
        !existingQuestion.options?.includes(updateQuestionDto.correctAnswer)
      ) {
        throw new BadRequestException(
          "correctAnswer must be one of the existing options",
        );
      }
    }

    // When options is provided but correctAnswer is not, we need to ensure
    // the new options include the existing question's correctAnswer
    if (
      updateQuestionDto.options !== undefined &&
      updateQuestionDto.correctAnswer === undefined
    ) {
      const existingQuestion = await this.prisma.question.findUnique({
        where: { id },
      });

      if (!existingQuestion) {
        throw new NotFoundException(`Question with ID ${id} not found`);
      }

      if (
        existingQuestion.correctAnswer &&
        (!Array.isArray(updateQuestionDto.options) ||
          !updateQuestionDto.options.includes(existingQuestion.correctAnswer))
      ) {
        throw new BadRequestException(
          "options must include existing correctAnswer",
        );
      }
    }

    try {
      const question = await this.prisma.question.update({
        where: { id },
        data: updateQuestionDto,
      });

      return this.mapPrismaQuestionToQuestion(question);
    } catch (error) {
      return this.handlePrismaNotFound(error, id);
    }
  }

  async remove(id: string) {
    try {
      await this.prisma.question.update({
        where: { id },
        data: { active: false },
      });
    } catch (error) {
      return this.handlePrismaNotFound(error, id);
    }
  }

  async bulkImport(bulkImportDto: BulkImportDto) {
    const { questions } = bulkImportDto;
    const seenContents = new Set<string>();
    const uniqueQuestions: BulkImportDto["questions"] = [];
    for (const q of questions) {
      const normalizedContent = q.content.trim();
      if (seenContents.has(normalizedContent)) continue;
      seenContents.add(normalizedContent);
      uniqueQuestions.push({ ...q, content: normalizedContent });
    }

    if (uniqueQuestions.length === 0) {
      return {
        count: 0,
        message: "Successfully imported 0 questions",
      };
    }

    try {
      const result = await this.prisma.$transaction(async (tx) => {
        await tx.$queryRaw`
          SELECT 1 FROM pg_advisory_xact_lock(hashtextextended('questions:bulk-import', 0))
        `;
        const existingQuestions = await tx.question.findMany({
          where: { content: { in: uniqueQuestions.map((q) => q.content) } },
          select: { content: true },
        });
        const existingContents = new Set(
          existingQuestions.map((q) => q.content),
        );
        const data = uniqueQuestions
          .filter((q) => !existingContents.has(q.content))
          .map((q) => ({
            content: q.content,
            options: q.options,
            correctAnswer: q.correctAnswer,
            difficulty: q.difficulty,
            category: q.category,
            active: q.active ?? true,
          }));

        if (data.length === 0) {
          return { count: 0 };
        }

        return tx.question.createMany({
          data,
        });
      });

      return {
        count: result.count,
        message: `Successfully imported ${result.count} questions`,
      };
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError) {
        if (error.code === "P2002") {
          // Unique constraint violation
          throw new BadRequestException(
            `Failed to import questions due to unique constraint violation. Some questions may already exist.`,
          );
        }
        // Re-throw other Prisma errors
        throw new BadRequestException(
          `Failed to import questions: ${error.message}`,
        );
      }
      // Re-throw non-Prisma errors
      throw error;
    }
  }

  private resolveCategoryFilter(
    category?: string,
    allowedCategories?: string[],
  ): Prisma.QuestionWhereInput["category"] {
    if (category) {
      if (category === "ALL") {
        // "ALL" represents all categories, no filter applied
        return undefined;
      }
      if (VALID_PRISMA_QUESTION_CATEGORIES.has(category)) {
        return category as PrismaQuestionCategory;
      }
      throw new BadRequestException(`Invalid category: ${category}`);
    }

    if (
      !allowedCategories ||
      allowedCategories.length === 0 ||
      allowedCategories.includes("ALL")
    ) {
      return undefined;
    }

    const validCategories = allowedCategories.filter(
      (c): c is PrismaQuestionCategory =>
        VALID_PRISMA_QUESTION_CATEGORIES.has(c),
    );
    if (validCategories.length === 0) {
      throw new BadRequestException(
        "No valid categories provided in allowedCategories",
      );
    }
    return {
      in: validCategories,
    };
  }

  async getRandom(
    difficulty?: QuestionDifficulty,
    excludeIds?: string[],
    category?: string,
    allowedCategories?: string[],
  ): Promise<Question> {
    const conditions: Prisma.Sql[] = [Prisma.sql`"active" = true`];

    if (difficulty) {
      conditions.push(Prisma.sql`"difficulty" = ${difficulty}::"Difficulty"`);
    }

    const categoryFilter = this.resolveCategoryFilter(
      category,
      allowedCategories,
    );
    if (typeof categoryFilter === "string") {
      conditions.push(
        Prisma.sql`"category" = ${categoryFilter}::"QuestionCategory"`,
      );
    } else if (
      categoryFilter &&
      "in" in categoryFilter &&
      Array.isArray(categoryFilter.in)
    ) {
      conditions.push(
        Prisma.sql`"category" IN (${Prisma.join(
          categoryFilter.in.map((c) => Prisma.sql`${c}::"QuestionCategory"`),
        )})`,
      );
    }

    if (excludeIds?.length) {
      conditions.push(Prisma.sql`"id" NOT IN (${Prisma.join(excludeIds)})`);
    }

    const whereSql = Prisma.join(conditions, " AND ");

    // Single round-trip without COUNT + OFFSET row-skipping race.
    // The CTE selects only "id" for random ordering and joins once to fetch the full row.
    const rows = await this.prisma.$queryRaw<PrismaQuestion[]>`
      WITH picked AS (
        SELECT "id"
        FROM "questions"
        WHERE ${whereSql}
        ORDER BY RANDOM()
        LIMIT 1
      )
      SELECT q."id",
             q."content",
             q."options",
             q."correctAnswer",
             q."difficulty",
             q."category",
             q."explanation",
             q."active",
             q."createdAt",
             q."updatedAt"
      FROM "questions" q
      JOIN picked p ON p."id" = q."id"
    `;

    const question = rows[0];
    if (!question) {
      throw new NotFoundException(
        "No active questions available matching the criteria",
      );
    }

    return this.mapPrismaQuestionToQuestion(question);
  }

  async getStats(id: string) {
    const question = await this.prisma.question.findUnique({
      where: { id },
    });

    if (!question) {
      throw new NotFoundException(`Question with ID ${id} not found`);
    }

    const groups = await this.prisma.answer.groupBy({
      by: ["isCorrect"],
      where: {
        round: {
          questionId: id,
        },
      },
      _count: {
        _all: true,
      },
      _sum: {
        responseTimeMs: true,
      },
    });

    let totalAppearances = 0;
    let correctAnswers = 0;
    let totalResponseTimeMs = 0;

    for (const group of groups) {
      const count = group._count._all;
      totalAppearances += count;
      if (group.isCorrect) {
        correctAnswers += count;
      }
      totalResponseTimeMs += group._sum.responseTimeMs ?? 0;
    }

    const incorrectAnswers = totalAppearances - correctAnswers;
    const actualDifficultyScore =
      totalAppearances > 0
        ? this.roundToStatsPrecision(correctAnswers / totalAppearances)
        : 0;
    const averageResponseTimeMs =
      totalAppearances > 0
        ? Math.round(totalResponseTimeMs / totalAppearances)
        : 0;

    return {
      questionId: id,
      totalAppearances,
      correctAnswers,
      incorrectAnswers,
      averageResponseTimeMs,
      actualDifficultyScore,
    };
  }
}
