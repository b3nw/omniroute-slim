import type { RegistryEntry } from "../../shared.ts";

export const inferxProvider: RegistryEntry = {
  id: "inferx",
  alias: "inferx",
  format: "openai",
  executor: "default",
  baseUrl: "https://model.inferx.net/v1/chat/completions",
  modelsUrl: "https://model.inferx.net/v1/models",
  authType: "apikey",
  authHeader: "bearer",
  models: [],
};
