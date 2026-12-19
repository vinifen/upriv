import { createContext } from "react";

export const VaultLinkContext = createContext<(url: string, label?: string) => void>(() => {});
