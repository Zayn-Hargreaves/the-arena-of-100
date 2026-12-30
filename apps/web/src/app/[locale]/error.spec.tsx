import "@testing-library/jest-dom/vitest";
import React from "react";
import { render, screen, fireEvent } from "@testing-library/react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextIntlClientProvider } from "next-intl";
import enMessages from "../../../messages/en.json";
import viMessages from "../../../messages/vi.json";
import LocaleError from "./error";

vi.unmock("next-intl");

describe("LocaleError", () => {
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  it("renders English translations and invokes reset when Try again is clicked", () => {
    const reset = vi.fn();
    const error = Object.assign(new Error("boom"), { digest: "err-123" });

    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <LocaleError error={error} reset={reset} />
      </NextIntlClientProvider>,
    );

    expect(screen.getByText(enMessages.ErrorPage.badge)).toBeInTheDocument();
    expect(screen.getByText(enMessages.ErrorPage.title)).toBeInTheDocument();
    expect(
      screen.getByText(enMessages.ErrorPage.description),
    ).toBeInTheDocument();
    expect(screen.getByText("Ref: err-123")).toBeInTheDocument();

    fireEvent.click(
      screen.getByRole("button", { name: enMessages.ErrorPage.tryAgain }),
    );
    expect(reset).toHaveBeenCalledTimes(1);

    expect(
      screen.getByRole("link", { name: enMessages.ErrorPage.goHome }),
    ).toHaveAttribute("href", "/");
  });

  it("renders Vietnamese translations for vi locale", () => {
    const reset = vi.fn();

    render(
      <NextIntlClientProvider locale="vi" messages={viMessages}>
        <LocaleError error={new Error("boom")} reset={reset} />
      </NextIntlClientProvider>,
    );

    expect(screen.getByText(viMessages.ErrorPage.badge)).toBeInTheDocument();
    expect(screen.getByText(viMessages.ErrorPage.title)).toBeInTheDocument();
    expect(
      screen.getByText(viMessages.ErrorPage.description),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: viMessages.ErrorPage.tryAgain }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: viMessages.ErrorPage.goHome }),
    ).toHaveAttribute("href", "/");
  });
});
