"use client";

import React, { useEffect } from "react";
import { useTranslations } from "next-intl";
import { Link } from "@/i18n/routing";

export default function LocaleError({
  error,
  reset,
}: Readonly<{
  error: Error & { digest?: string };
  reset: () => void;
}>) {
  const t = useTranslations("ErrorPage");

  useEffect(() => {
    console.error("Unhandled route error:", error);
  }, [error]);

  return (
    <main className="min-h-[80vh] flex items-center justify-center p-6">
      <div className="max-w-md w-full bg-white border-[4px] border-candy-ink rounded-3xl p-8 shadow-[8px_8px_0_0_#2B2D42] text-center space-y-5">
        <span className="inline-block px-3 py-1 rounded-full bg-candy-red text-white border-[2px] border-candy-ink font-display font-black text-xs uppercase tracking-wider">
          {t("badge")}
        </span>

        <h1 className="font-display font-black text-2xl text-candy-ink">
          {t("title")}
        </h1>

        <p className="text-sm font-medium text-candy-ink/75 leading-relaxed">
          {t("description")}
        </p>

        {error.digest && (
          <p className="text-xs font-mono text-candy-ink/50">
            {t("reference", { digest: error.digest })}
          </p>
        )}

        <div className="flex flex-wrap items-center justify-center gap-3 pt-2">
          <button
            type="button"
            onClick={reset}
            className="px-6 py-3 rounded-2xl bg-candy-yellow text-candy-ink border-[3px] border-candy-ink shadow-[4px_4px_0_0_#2B2D42] hover:-translate-y-0.5 active:translate-y-0.5 font-display font-black text-sm uppercase cursor-pointer transition-transform"
          >
            {t("tryAgain")}
          </button>
          <Link
            href="/"
            className="px-6 py-3 rounded-2xl bg-white text-candy-ink border-[3px] border-candy-ink shadow-[4px_4px_0_0_#2B2D42] hover:-translate-y-0.5 active:translate-y-0.5 font-display font-black text-sm uppercase transition-transform"
          >
            {t("goHome")}
          </Link>
        </div>
      </div>
    </main>
  );
}
