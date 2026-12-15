// Entry of the smoke-only build (`vite build --mode smoke`). Not part of the production bundle:
// scripts/smoke/run-smoke.mjs adds the emitted smoke/feasibility.js to a copy of the packaged XPI.
import "./csp-watch"; // first: records CSP violations from here on
import { installFeasibilityProbe } from "./probe";

installFeasibilityProbe();
