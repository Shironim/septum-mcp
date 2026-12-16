#!/usr/bin/env bun
import { createCliHandlers, runCLI } from "../src/index.ts";

void runCLI(process.argv, createCliHandlers());
