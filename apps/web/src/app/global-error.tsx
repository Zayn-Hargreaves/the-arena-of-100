"use client";

import { useEffect } from "react";

export default function GlobalError({
  error,
  reset,
}: Readonly<{
  error: Error & { digest?: string };
  reset: () => void;
}>) {
  useEffect(() => {
    console.error("Unhandled global error:", error);
  }, [error]);

  return (
    <html lang="en">
      <body
        style={{
          margin: 0,
          minHeight: "100vh",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          padding: "24px",
          backgroundColor: "#FFF8F0",
          color: "#2B2D42",
          fontFamily:
            'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
        }}
      >
        <main
          style={{
            maxWidth: "460px",
            width: "100%",
            backgroundColor: "#FFFFFF",
            border: "4px solid #2B2D42",
            borderRadius: "24px",
            padding: "32px",
            boxShadow: "8px 8px 0 0 #2B2D42",
            textAlign: "center",
          }}
        >
          <p
            style={{
              margin: "0 0 8px",
              fontSize: "12px",
              fontWeight: 900,
              letterSpacing: "0.08em",
              textTransform: "uppercase",
              color: "#E63946",
            }}
          >
            Unexpected Error
          </p>
          <h1
            style={{
              margin: "0 0 12px",
              fontSize: "24px",
              fontWeight: 900,
            }}
          >
            Something went wrong
          </h1>
          <p
            style={{
              margin: "0 0 24px",
              fontSize: "14px",
              lineHeight: 1.5,
              color: "#4A4E69",
            }}
          >
            The application hit an unexpected error. Please try again.
          </p>
          {error.digest && (
            <p
              style={{
                margin: "0 0 20px",
                fontSize: "12px",
                fontFamily: "monospace",
                color: "#6C757D",
              }}
            >
              Ref: {error.digest}
            </p>
          )}
          <div
            style={{
              display: "flex",
              gap: "12px",
              justifyContent: "center",
              flexWrap: "wrap",
            }}
          >
            <button
              type="button"
              onClick={reset}
              style={{
                padding: "12px 24px",
                borderRadius: "14px",
                border: "3px solid #2B2D42",
                backgroundColor: "#FFD000",
                color: "#2B2D42",
                fontWeight: 900,
                fontSize: "14px",
                cursor: "pointer",
                boxShadow: "3px 3px 0 0 #2B2D42",
              }}
            >
              Try again
            </button>
            <button
              type="button"
              onClick={() => {
                window.location.assign("/");
              }}
              style={{
                padding: "12px 24px",
                borderRadius: "14px",
                border: "3px solid #2B2D42",
                backgroundColor: "#FFFFFF",
                color: "#2B2D42",
                fontWeight: 900,
                fontSize: "14px",
                cursor: "pointer",
                boxShadow: "3px 3px 0 0 #2B2D42",
              }}
            >
              Go home
            </button>
          </div>
        </main>
      </body>
    </html>
  );
}
