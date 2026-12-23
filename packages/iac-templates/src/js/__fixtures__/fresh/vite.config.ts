// @ts-nocheck: this fixture runs on Deno, whose types OpsCrew does not install.
import { fresh } from "@fresh/plugin-vite";
import { defineConfig } from "vite";

export default defineConfig({ plugins: [fresh()] });
