"use client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useState } from "react";
import { UiProvider } from "../lib/client";
import { VerificationDialog } from "./ui";

export default function Providers({ children }) {
  const [client] = useState(() => new QueryClient({ defaultOptions: { queries: { staleTime: 5000, refetchOnWindowFocus: false } } }));
  return (
    <QueryClientProvider client={client}>
      <UiProvider renderVerification={(d, close) => <VerificationDialog dialog={d} onClose={close} />}>{children}</UiProvider>
    </QueryClientProvider>
  );
}
