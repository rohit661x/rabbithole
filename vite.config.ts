import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv } from "vite";

export default defineConfig(({ command, mode }) => {
  const env = { ...loadEnv(mode, process.cwd(), "VITE_"), ...process.env };
  // A build without these deploys a blank page, so refuse to make one.
  for (const k of ["VITE_SUPABASE_URL", "VITE_SUPABASE_KEY"]) if (command === "build" && !env[k]) throw new Error(`${k} is missing`);
  return { plugins: [react()] };
});
