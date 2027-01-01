import { BadRequestException, NotFoundException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { QuestionService } from "./question.service";
import { PrismaService } from "../prisma/prisma.service";
import {
  GetQuestionsDto,
  QuestionDifficulty,
  QuestionCategory,
} from "./dto/get-questions.dto";
import { BulkImportDto } from "./dto/bulk-import.dto";

describe("QuestionService", () => {
  let service: QuestionService;

  const mockPrismaService = {
    $queryRaw: vi.fn(),
    $transaction: vi.fn(),
    question: {
      create: vi.fn(),
      findMany: vi.fn(),
      findUnique: vi.fn(),
      count: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
      createMany: vi.fn(),
      findFirst: vi.fn(),
    },
    answer: {
      findMany: vi.fn(),
      groupBy: vi.fn(),
    },
  };

  beforeEach(() => {
    mockPrismaService.$transaction.mockImplementation(
      async (fn: (tx: typeof mockPrismaService) => unknown) =>
        fn(mockPrismaService),
    );
    mockPrismaService.$queryRaw.mockResolvedValue([{ "?column?": 1 }]);
    service = new QuestionService(
      mockPrismaService as unknown as PrismaService,
    );
  });

  afterEach(() => {
    vi.resetAllMocks();
  });

  it("should be defined", () => {
    expect(service).toBeDefined();
  });

  describe("findAll", () => {
    const mockQuestions = [
      {
        id: "1",
        content: "Test question 1",
        options: [],
        correctAnswer: "0",
        difficulty: QuestionDifficulty.EASY,
        category: QuestionCategory.GENERAL,
        active: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      {
        id: "2",
        content: "Test question 2",
        options: [],
        correctAnswer: "0",
        difficulty: QuestionDifficulty.MEDIUM,
        category: QuestionCategory.GENERAL,
        active: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ];

    const mockCount = 2;

    beforeEach(() => {
      mockPrismaService.question.findMany.mockResolvedValue(mockQuestions);
      mockPrismaService.question.count.mockResolvedValue(mockCount);
    });

    it("should cap the limit at MAX_LIMIT", async () => {
      const query: GetQuestionsDto = { page: 1, limit: 150 }; // Exceeds MAX_LIMIT of 100

      const result = await service.findAll(query);

      // Should use capped limit of 100 instead of 150
      expect(mockPrismaService.question.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          take: 100,
        }),
      );

      // Skip calculation should use capped limit
      expect(mockPrismaService.question.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          skip: 0, // (page - 1) * limit = (1 - 1) * 100 = 0
        }),
      );

      // Response should reflect the capped limit
      expect(result.meta.limit).toBe(100);
    });

    it("should use provided limit when below MAX_LIMIT", async () => {
      const query: GetQuestionsDto = { page: 1, limit: 50 }; // Below MAX_LIMIT of 100

      const result = await service.findAll(query);

      // Should use the provided limit of 50
      expect(mockPrismaService.question.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          take: 50,
        }),
      );

      // Skip calculation should use provided limit
      expect(mockPrismaService.question.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          skip: 0, // (page - 1) * limit = (1 - 1) * 50 = 0
        }),
      );

      // Response should reflect the provided limit
      expect(result.meta.limit).toBe(50);
    });

    it("should use default limit when none provided", async () => {
      const query: GetQuestionsDto = { page: 1 }; // No limit provided, should default to 20

      const result = await service.findAll(query);

      // Should use the default limit of 20
      expect(mockPrismaService.question.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          take: 20,
        }),
      );

      // Skip calculation should use default limit
      expect(mockPrismaService.question.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          skip: 0, // (page - 1) * limit = (1 - 1) * 20 = 0
        }),
      );

      // Response should reflect the default limit
      expect(result.meta.limit).toBe(20);
    });

    it("should apply difficulty, active, and search filters correctly", async () => {
      const query: GetQuestionsDto = {
        page: 1,
        limit: 10,
        difficulty: QuestionDifficulty.EASY,
        active: true,
        search: "Paris",
      };

      await service.findAll(query);

      expect(mockPrismaService.question.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            difficulty: QuestionDifficulty.EASY,
            active: true,
            content: {
              contains: "Paris",
              mode: "insensitive",
            },
          },
        }),
      );
    });

    it("should apply category filter correctly", async () => {
      const query: GetQuestionsDto = {
        page: 1,
        limit: 10,
        category: QuestionCategory.SCIENCE,
      };

      await service.findAll(query);

      expect(mockPrismaService.question.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            category: QuestionCategory.SCIENCE,
          },
        }),
      );
    });

    it("should throw when dependency fails", async () => {
      const query: GetQuestionsDto = { page: 1, limit: 20 };
      const dbError = new Error("DB failed");

      mockPrismaService.question.findMany.mockRejectedValueOnce(dbError);
      mockPrismaService.question.count.mockResolvedValueOnce(0);

      await expect(service.findAll(query)).rejects.toThrow("DB failed");
      expect(mockPrismaService.question.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          skip: 0,
          take: 20,
        }),
      );
    });
  });

  describe("create", () => {
    const createDto = {
      content: "What is 2 + 2?",
      options: ["3", "4", "5", "6"],
      correctAnswer: "4",
      difficulty: QuestionDifficulty.EASY,
      category: QuestionCategory.GENERAL,
    };

    it("should create and return question", async () => {
      const created = {
        id: "q-1",
        ...createDto,
        active: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      mockPrismaService.question.create.mockResolvedValueOnce(created);

      const result = await service.create(createDto);

      expect(mockPrismaService.question.create).toHaveBeenCalledWith({
        data: {
          ...createDto,
          active: true,
        },
      });
      expect(result).toEqual(created);
    });

    it("should throw when dependency fails", async () => {
      const dbError = new Error("Create failed");
      mockPrismaService.question.create.mockRejectedValueOnce(dbError);

      await expect(service.create(createDto)).rejects.toThrow("Create failed");
      expect(mockPrismaService.question.create).toHaveBeenCalledWith({
        data: {
          ...createDto,
          active: true,
        },
      });
    });
  });

  describe("findOne", () => {
    it("should return question when found", async () => {
      const id = "q-1";
      const question = {
        id,
        content: "Question",
        options: [],
        correctAnswer: "0",
        difficulty: QuestionDifficulty.EASY,
        category: QuestionCategory.GENERAL,
        active: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      mockPrismaService.question.findUnique.mockResolvedValueOnce(question);

      const result = await service.findOne(id);

      expect(mockPrismaService.question.findUnique).toHaveBeenCalledWith({
        where: { id },
      });
      expect(result).toEqual(question);
    });

    it("should preserve string array options correctly", async () => {
      const id = "q-1";
      const question = {
        id,
        content: "Question",
        options: ["Paris", "London", "Berlin", "Madrid"],
        correctAnswer: "Paris",
        difficulty: QuestionDifficulty.EASY,
        category: QuestionCategory.GENERAL,
        active: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      mockPrismaService.question.findUnique.mockResolvedValueOnce(question);

      const result = await service.findOne(id);

      expect(Array.isArray(result.options)).toBe(true);
      expect(result.options).toEqual(["Paris", "London", "Berlin", "Madrid"]);
    });

    it("should map the category field correctly from prismaQuestion", async () => {
      const id = "q-1";
      const question = {
        id,
        content: "Question",
        options: ["A", "B"],
        correctAnswer: "A",
        difficulty: QuestionDifficulty.EASY,
        category: QuestionCategory.SCIENCE,
        active: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      mockPrismaService.question.findUnique.mockResolvedValueOnce(question);

      const result = await service.findOne(id);

      expect(result.category).toBe(QuestionCategory.SCIENCE);
    });

    it("should map the explanation field when present on prismaQuestion", async () => {
      const id = "q-1";
      const question = {
        id,
        content: "Question",
        options: ["A", "B"],
        correctAnswer: "A",
        explanation: "Because A is correct",
        difficulty: QuestionDifficulty.EASY,
        category: QuestionCategory.SCIENCE,
        active: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      mockPrismaService.question.findUnique.mockResolvedValueOnce(question);

      const result = await service.findOne(id);

      expect(result.explanation).toBe("Because A is correct");
    });

    it("should throw NotFoundException when not found", async () => {
      const id = "q-404";
      mockPrismaService.question.findUnique.mockResolvedValueOnce(null);

      await expect(service.findOne(id)).rejects.toThrow(NotFoundException);
      expect(mockPrismaService.question.findUnique).toHaveBeenCalledWith({
        where: { id },
      });
    });
  });

  describe("update", () => {
    const id = "q-1";
    const updateDto = {
      content: "Updated question",
      active: false,
    };

    it("should update and return question", async () => {
      const updated = {
        id,
        content: "Updated question",
        options: [],
        correctAnswer: "0",
        difficulty: QuestionDifficulty.EASY,
        category: QuestionCategory.GENERAL,
        active: false,
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      mockPrismaService.question.update.mockResolvedValueOnce(updated);

      const result = await service.update(id, updateDto);

      expect(mockPrismaService.question.update).toHaveBeenCalledWith({
        where: { id },
        data: updateDto,
      });
      expect(result).toEqual(updated);
    });

    it("should throw NotFoundException on Prisma P2025", async () => {
      const prismaError = Object.assign(
        Object.create(Prisma.PrismaClientKnownRequestError.prototype),
        { code: "P2025" },
      );

      mockPrismaService.question.update.mockRejectedValueOnce(prismaError);

      await expect(service.update(id, updateDto)).rejects.toThrow(
        NotFoundException,
      );
    });

    it("should re-throw generic errors in handlePrismaNotFound", async () => {
      const genericError = new Error("Connection failed");
      mockPrismaService.question.update.mockRejectedValueOnce(genericError);

      await expect(service.update(id, updateDto)).rejects.toThrow(
        "Connection failed",
      );
    });

    describe("partial update validation", () => {
      const existingQuestion = {
        id,
        content: "Original question",
        options: ["A", "B", "C", "D"],
        correctAnswer: "A",
        difficulty: QuestionDifficulty.EASY,
        category: QuestionCategory.GENERAL,
        active: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      it("should throw BadRequestException when correctAnswer is not in existing options", async () => {
        const updateDtoWithInvalidAnswer = {
          correctAnswer: "X", // Not in existing options
        };

        mockPrismaService.question.findUnique.mockResolvedValueOnce(
          existingQuestion,
        );

        await expect(
          service.update(id, updateDtoWithInvalidAnswer),
        ).rejects.toThrow(
          new BadRequestException(
            "correctAnswer must be one of the existing options",
          ),
        );

        // Should not call update since validation failed
        expect(mockPrismaService.question.update).not.toHaveBeenCalled();
      });

      it("should allow valid correctAnswer when it exists in options", async () => {
        const updateDtoWithValidAnswer = {
          correctAnswer: "B", // Exists in existing options
        };

        const updated = {
          ...existingQuestion,
          correctAnswer: "B",
          updatedAt: new Date(),
        };

        mockPrismaService.question.findUnique.mockResolvedValueOnce(
          existingQuestion,
        );
        mockPrismaService.question.update.mockResolvedValueOnce(updated);

        const result = await service.update(id, updateDtoWithValidAnswer);

        expect(mockPrismaService.question.findUnique).toHaveBeenCalledWith({
          where: { id },
        });
        expect(mockPrismaService.question.update).toHaveBeenCalledWith({
          where: { id },
          data: updateDtoWithValidAnswer,
        });
        expect(result).toEqual(updated);
      });

      it("should not validate correctAnswer against existing options when both options and correctAnswer are provided", async () => {
        const updateDtoWithBothFields = {
          options: ["X", "Y", "Z"],
          correctAnswer: "X", // Valid in new options, but not in existing ones
        };

        const updated = {
          ...existingQuestion,
          options: ["X", "Y", "Z"],
          correctAnswer: "X",
          updatedAt: new Date(),
        };

        // Should not call findUnique since we don't need to validate against existing options
        mockPrismaService.question.update.mockResolvedValueOnce(updated);

        const result = await service.update(id, updateDtoWithBothFields);

        expect(mockPrismaService.question.findUnique).not.toHaveBeenCalled();
        expect(mockPrismaService.question.update).toHaveBeenCalledWith({
          where: { id },
          data: updateDtoWithBothFields,
        });
        expect(result).toEqual(updated);
      });

      it("should throw NotFoundException when trying to update non-existent question", async () => {
        const updateDtoWithCorrectAnswer = {
          correctAnswer: "B",
        };

        mockPrismaService.question.findUnique.mockResolvedValueOnce(null);

        await expect(
          service.update(id, updateDtoWithCorrectAnswer),
        ).rejects.toThrow(NotFoundException);
      });

      it("should throw BadRequestException when options does not include existing correctAnswer", async () => {
        const updateDtoWithInvalidOptions = {
          options: ["B", "C", "D"], // Does not include "A" (existing correctAnswer)
        };

        mockPrismaService.question.findUnique.mockResolvedValueOnce(
          existingQuestion,
        );

        await expect(
          service.update(id, updateDtoWithInvalidOptions),
        ).rejects.toThrow(
          new BadRequestException(
            "options must include existing correctAnswer",
          ),
        );

        expect(mockPrismaService.question.update).not.toHaveBeenCalled();
      });

      it("should allow options update when it includes existing correctAnswer", async () => {
        const updateDtoWithValidOptions = {
          options: ["A", "X", "Y", "Z"], // Includes "A" (existing correctAnswer)
        };

        const updated = {
          ...existingQuestion,
          options: ["A", "X", "Y", "Z"],
          updatedAt: new Date(),
        };

        mockPrismaService.question.findUnique.mockResolvedValueOnce(
          existingQuestion,
        );
        mockPrismaService.question.update.mockResolvedValueOnce(updated);

        const result = await service.update(id, updateDtoWithValidOptions);

        expect(mockPrismaService.question.findUnique).toHaveBeenCalledWith({
          where: { id },
        });
        expect(mockPrismaService.question.update).toHaveBeenCalledWith({
          where: { id },
          data: updateDtoWithValidOptions,
        });
        expect(result).toEqual(updated);
      });

      it("should throw NotFoundException when trying to update options for non-existent question", async () => {
        const updateDtoWithOptions = {
          options: ["A", "B", "C"],
        };

        mockPrismaService.question.findUnique.mockResolvedValueOnce(null);

        await expect(service.update(id, updateDtoWithOptions)).rejects.toThrow(
          NotFoundException,
        );
      });
    });
  });

  describe("remove", () => {
    it("should soft delete question successfully", async () => {
      const id = "q-1";
      mockPrismaService.question.update.mockResolvedValueOnce({
        id,
        active: false,
      });

      await expect(service.remove(id)).resolves.toBeUndefined();
      expect(mockPrismaService.question.update).toHaveBeenCalledWith({
        where: { id },
        data: { active: false },
      });
    });

    it("should throw NotFoundException on Prisma P2025", async () => {
      const id = "q-404";
      const prismaError = Object.assign(
        Object.create(Prisma.PrismaClientKnownRequestError.prototype),
        { code: "P2025" },
      );

      mockPrismaService.question.update.mockRejectedValueOnce(prismaError);

      await expect(service.remove(id)).rejects.toThrow(NotFoundException);
    });

    it("should re-throw generic errors in handlePrismaNotFound", async () => {
      const id = "q-1";
      const genericError = new Error("Connection failed");
      mockPrismaService.question.update.mockRejectedValueOnce(genericError);

      await expect(service.remove(id)).rejects.toThrow("Connection failed");
    });
  });

  describe("bulkImport", () => {
    const bulkImportDto: BulkImportDto = {
      questions: [
        {
          content: "What is 2 + 2?",
          options: ["3", "4", "5", "6"],
          correctAnswer: "4",
          difficulty: QuestionDifficulty.EASY,
          category: QuestionCategory.GENERAL,
          active: true,
        },
        {
          content: "What is the capital of Spain?",
          options: ["Madrid", "Barcelona", "Seville", "Valencia"],
          correctAnswer: "Madrid",
          difficulty: QuestionDifficulty.MEDIUM,
          category: QuestionCategory.GENERAL,
        },
      ],
    };

    it("should import questions in bulk and return count summary", async () => {
      mockPrismaService.question.findMany.mockResolvedValueOnce([]);
      mockPrismaService.question.createMany.mockResolvedValueOnce({ count: 2 });

      const result = await service.bulkImport(bulkImportDto);

      expect(mockPrismaService.question.findMany).toHaveBeenCalledWith({
        where: {
          content: {
            in: ["What is 2 + 2?", "What is the capital of Spain?"],
          },
        },
        select: { content: true },
      });
      expect(mockPrismaService.question.createMany).toHaveBeenCalledWith({
        data: [
          {
            content: "What is 2 + 2?",
            options: ["3", "4", "5", "6"],
            correctAnswer: "4",
            difficulty: QuestionDifficulty.EASY,
            category: QuestionCategory.GENERAL,
            active: true,
          },
          {
            content: "What is the capital of Spain?",
            options: ["Madrid", "Barcelona", "Seville", "Valencia"],
            correctAnswer: "Madrid",
            difficulty: QuestionDifficulty.MEDIUM,
            category: QuestionCategory.GENERAL,
            active: true,
          },
        ],
      });
      expect(result).toEqual({
        count: 2,
        message: "Successfully imported 2 questions",
      });
    });

    it("should deduplicate intra-batch and already-existing questions by content", async () => {
      mockPrismaService.question.findMany.mockResolvedValueOnce([
        { content: "What is 2 + 2?" },
      ]);
      mockPrismaService.question.createMany.mockResolvedValueOnce({ count: 1 });

      const result = await service.bulkImport({
        questions: [
          ...bulkImportDto.questions,
          {
            ...bulkImportDto.questions[1],
            content: "  What is the capital of Spain?  ",
          },
        ],
      });

      expect(mockPrismaService.question.createMany).toHaveBeenCalledWith({
        data: [
          {
            content: "What is the capital of Spain?",
            options: ["Madrid", "Barcelona", "Seville", "Valencia"],
            correctAnswer: "Madrid",
            difficulty: QuestionDifficulty.MEDIUM,
            category: QuestionCategory.GENERAL,
            active: true,
          },
        ],
      });
      expect(result).toEqual({
        count: 1,
        message: "Successfully imported 1 questions",
      });
    });

    it("should skip createMany and return count 0 when all questions already exist", async () => {
      mockPrismaService.question.findMany.mockResolvedValueOnce([
        { content: "What is 2 + 2?" },
        { content: "What is the capital of Spain?" },
      ]);

      const result = await service.bulkImport(bulkImportDto);

      expect(mockPrismaService.question.createMany).not.toHaveBeenCalled();
      expect(result).toEqual({
        count: 0,
        message: "Successfully imported 0 questions",
      });
    });

    it("should throw when dependency fails", async () => {
      mockPrismaService.question.findMany.mockResolvedValueOnce([]);
      const dbError = new Error("Bulk insert failed");
      mockPrismaService.question.createMany.mockRejectedValueOnce(dbError);

      await expect(service.bulkImport(bulkImportDto)).rejects.toThrow(
        "Bulk insert failed",
      );
    });

    it("should handle Prisma unique constraint errors", async () => {
      mockPrismaService.question.findMany.mockResolvedValueOnce([]);
      const prismaError = Object.assign(
        Object.create(Prisma.PrismaClientKnownRequestError.prototype),
        { code: "P2002" },
      );
      mockPrismaService.question.createMany.mockRejectedValueOnce(prismaError);

      await expect(service.bulkImport(bulkImportDto)).rejects.toThrow(
        new BadRequestException(
          "Failed to import questions due to unique constraint violation. Some questions may already exist.",
        ),
      );
    });

    it("should re-throw generic non-Prisma errors", async () => {
      mockPrismaService.question.findMany.mockResolvedValueOnce([]);
      const genericError = new Error("Database offline");
      mockPrismaService.question.createMany.mockRejectedValueOnce(genericError);

      await expect(service.bulkImport(bulkImportDto)).rejects.toThrow(
        "Database offline",
      );
    });

    it("should handle and throw BadRequestException for other Prisma errors (not P2002)", async () => {
      mockPrismaService.question.findMany.mockResolvedValueOnce([]);
      const prismaError = Object.assign(
        Object.create(Prisma.PrismaClientKnownRequestError.prototype),
        { code: "P2003", message: "Foreign key constraint failed" },
      );
      mockPrismaService.question.createMany.mockRejectedValueOnce(prismaError);

      await expect(service.bulkImport(bulkImportDto)).rejects.toThrow(
        new BadRequestException(
          "Failed to import questions: Foreign key constraint failed",
        ),
      );
    });
  });

  describe("getRandom", () => {
    const mockQuestion = {
      id: "q-random-1",
      content: "Random question?",
      options: ["A", "B", "C", "D"],
      correctAnswer: "A",
      difficulty: QuestionDifficulty.EASY,
      category: QuestionCategory.GENERAL,
      active: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    const flattenSqlArg = (arg: unknown, outValues: unknown[]): string => {
      if (
        arg &&
        typeof arg === "object" &&
        "strings" in arg &&
        Array.isArray((arg as { strings: unknown }).strings) &&
        "values" in arg &&
        Array.isArray((arg as { values: unknown }).values)
      ) {
        const sqlFragment = arg as { strings: string[]; values: unknown[] };
        let combined = sqlFragment.strings[0] ?? "";
        for (let i = 0; i < sqlFragment.values.length; i++) {
          combined += flattenSqlArg(sqlFragment.values[i], outValues);
          combined += sqlFragment.strings[i + 1] ?? "";
        }
        return combined;
      }
      outValues.push(arg);
      return "$?";
    };

    const getLastRawSql = () => {
      const call = mockPrismaService.$queryRaw.mock.calls.at(-1) as unknown[];
      const strings = call[0] as readonly string[];
      const args = call.slice(1);
      const values: unknown[] = [];
      let sql = strings[0] ?? "";
      for (let i = 0; i < args.length; i++) {
        sql += flattenSqlArg(args[i], values);
        sql += strings[i + 1] ?? "";
      }
      return { sql, values };
    };

    it("should return a random active question in a single query", async () => {
      mockPrismaService.$queryRaw.mockResolvedValueOnce([mockQuestion]);

      const result = await service.getRandom();

      expect(mockPrismaService.question.count).not.toHaveBeenCalled();
      expect(mockPrismaService.question.findFirst).not.toHaveBeenCalled();
      expect(mockPrismaService.$queryRaw).toHaveBeenCalledTimes(1);
      const { sql, values } = getLastRawSql();
      expect(sql).toContain('FROM "questions"');
      expect(sql).toContain('"active" = true');
      expect(sql).toContain("ORDER BY RANDOM()");
      expect(sql).toContain("LIMIT 1");
      expect(values).toEqual([]);
      expect(result).toEqual(mockQuestion);
    });

    it("should apply difficulty and excludeIds filters", async () => {
      mockPrismaService.$queryRaw.mockResolvedValueOnce([mockQuestion]);

      const result = await service.getRandom(QuestionDifficulty.MEDIUM, [
        "q-old-1",
      ]);

      const { sql, values } = getLastRawSql();
      expect(sql).toContain('"difficulty" =');
      expect(sql).toContain('"id" NOT IN');
      expect(values).toEqual([QuestionDifficulty.MEDIUM, "q-old-1"]);
      expect(result).toEqual(mockQuestion);
    });

    it("should throw NotFoundException if no question matches", async () => {
      mockPrismaService.$queryRaw.mockResolvedValueOnce([]);

      await expect(service.getRandom()).rejects.toThrow(NotFoundException);
    });

    it("should apply category filter when category is provided and not 'ALL'", async () => {
      mockPrismaService.$queryRaw.mockResolvedValueOnce([mockQuestion]);

      await service.getRandom(undefined, undefined, QuestionCategory.SCIENCE);

      const { sql, values } = getLastRawSql();
      expect(sql).toContain('"category" =');
      expect(values).toEqual([QuestionCategory.SCIENCE]);
    });

    it("should ignore category filter when category is 'ALL'", async () => {
      mockPrismaService.$queryRaw.mockResolvedValueOnce([mockQuestion]);

      await service.getRandom(undefined, undefined, "ALL");

      const { sql, values } = getLastRawSql();
      expect(sql).toContain('WHERE "active" = true');
      expect(sql).not.toContain('"category" =');
      expect(sql).not.toContain('"category" IN');
      expect(values).toEqual([]);
    });

    it("should throw BadRequestException when category is invalid", async () => {
      await expect(
        service.getRandom(undefined, undefined, "INVALID"),
      ).rejects.toThrow(BadRequestException);
    });

    it("should ignore category filter when allowedCategories is ['ALL']", async () => {
      mockPrismaService.$queryRaw.mockResolvedValueOnce([mockQuestion]);

      await service.getRandom(undefined, undefined, undefined, ["ALL"]);

      const { sql, values } = getLastRawSql();
      expect(sql).toContain('WHERE "active" = true');
      expect(sql).not.toContain('"category" =');
      expect(sql).not.toContain('"category" IN');
      expect(values).toEqual([]);
    });

    it("should throw BadRequestException when allowedCategories contains only invalid categories", async () => {
      await expect(
        service.getRandom(undefined, undefined, undefined, ["INVALID"]),
      ).rejects.toThrow(BadRequestException);
    });

    it("should filter by valid categories when allowedCategories contains both valid and invalid categories", async () => {
      mockPrismaService.$queryRaw.mockResolvedValueOnce([mockQuestion]);

      await service.getRandom(undefined, undefined, undefined, [
        "INVALID",
        QuestionCategory.SCIENCE,
      ]);

      const { sql, values } = getLastRawSql();
      expect(sql).toContain('"category" IN');
      expect(values).toEqual([QuestionCategory.SCIENCE]);
    });

    it("should combine category, difficulty, and excludeIds filters", async () => {
      mockPrismaService.$queryRaw.mockResolvedValueOnce([mockQuestion]);

      await service.getRandom(
        QuestionDifficulty.HARD,
        ["q-1", "q-2"],
        QuestionCategory.TECHNOLOGY,
      );

      const { sql, values } = getLastRawSql();
      expect(sql).toContain('"difficulty" =');
      expect(sql).toContain('"category" =');
      expect(sql).toContain('"id" NOT IN');
      expect(values).toEqual([
        QuestionDifficulty.HARD,
        QuestionCategory.TECHNOLOGY,
        "q-1",
        "q-2",
      ]);
    });
  });

  describe("getStats", () => {
    const questionId = "q-stats-1";
    const mockQuestion = { id: questionId, content: "Stats?" };

    it("should throw NotFoundException if question does not exist", async () => {
      mockPrismaService.question.findUnique.mockResolvedValueOnce(null);

      await expect(service.getStats(questionId)).rejects.toThrow(
        NotFoundException,
      );
    });

    it("should return zeroed statistics if question has never been played", async () => {
      mockPrismaService.question.findUnique.mockResolvedValueOnce(mockQuestion);
      mockPrismaService.answer.groupBy.mockResolvedValueOnce([]);

      const result = await service.getStats(questionId);

      expect(mockPrismaService.answer.findMany).not.toHaveBeenCalled();
      expect(mockPrismaService.answer.groupBy).toHaveBeenCalledWith({
        by: ["isCorrect"],
        where: { round: { questionId } },
        _count: { _all: true },
        _sum: { responseTimeMs: true },
      });
      expect(result).toEqual({
        questionId,
        totalAppearances: 0,
        correctAnswers: 0,
        incorrectAnswers: 0,
        averageResponseTimeMs: 0,
        actualDifficultyScore: 0,
      });
    });

    it("should calculate correctRatio and averageResponseTimeMs from SQL groupBy successfully", async () => {
      mockPrismaService.question.findUnique.mockResolvedValueOnce(mockQuestion);
      mockPrismaService.answer.groupBy.mockResolvedValueOnce([
        {
          isCorrect: true,
          _count: { _all: 3 },
          _sum: { responseTimeMs: 3700 },
        },
        {
          isCorrect: false,
          _count: { _all: 1 },
          _sum: { responseTimeMs: 2000 },
        },
      ]);

      const result = await service.getStats(questionId);

      expect(mockPrismaService.answer.findMany).not.toHaveBeenCalled();
      expect(result).toEqual({
        questionId,
        totalAppearances: 4,
        correctAnswers: 3,
        incorrectAnswers: 1,
        averageResponseTimeMs: 1425, // (3700+2000)/4 = 1425
        actualDifficultyScore: 0.75, // 3 / 4
      });
    });
  });
});
