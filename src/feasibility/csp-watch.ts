// Records CSP violations raised in the event page. Imported first by the smoke entry so a
// violation thrown while a dependency initializes is still seen (the smoke asserts there are none).
export interface CspViolation {
  directive: string;
  blocked: string;
  source: string;
}

export const cspViolations: CspViolation[] = [];

globalThis.document?.addEventListener("securitypolicyviolation", (e) => {
  cspViolations.push({ directive: e.violatedDirective, blocked: e.blockedURI, source: `${e.sourceFile}:${e.lineNumber}` });
  console.log(`TBAS_SMOKE_CSP_VIOLATION ${e.violatedDirective} blocked=${e.blockedURI} at ${e.sourceFile}:${e.lineNumber}`);
});
