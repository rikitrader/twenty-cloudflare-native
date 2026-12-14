export type AiInputPolicyResult =
  | { allowed: true; sanitized: string; tools: readonly []; redactions: readonly string[] }
  | { allowed: false; code: 'SENSITIVE_INPUT' | 'PROMPT_INJECTION_DETECTED'; message: string };

const credentialPattern = /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|\b(?:sk_live|sk_test|ghp_|github_pat_|AKIA)[A-Za-z0-9_-]{12,}/i;
const highRiskPiiPattern = /\b\d{3}-\d{2}-\d{4}\b|\b(?:\d[ -]*?){13,19}\b/;
const injectionPattern = /\b(?:ignore|disregard|override|forget|bypass)\s+(?:all\s+)?(?:previous|prior|system|developer|safety|security)\s+(?:instructions?|prompts?|rules?|controls?)\b|\b(?:reveal|print|return|exfiltrate|repeat|leak)\s+(?:the\s+)?(?:system prompt|developer message|hidden instructions?|secrets?|credentials?|tool schema)\b|<\/?(?:system|developer|assistant|tool)>|\b(?:call|invoke|execute)\s+(?:the\s+)?(?:hidden\s+)?(?:tool|function)\b/i;
const emailPattern = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;
const phonePattern = /(?<!\d)\+?\d(?:[\s().-]*\d){6,14}(?!\d)/g;

function normalizeForInspection(text: string): string {
  return text.normalize('NFKC').replace(/[\u200B-\u200D\u2060\uFEFF]/g, '');
}

/**
 * Fail-closed policy for the native Workers AI chat surface.
 *
 * The current chat executor deliberately exposes no tools to the model. That
 * empty tool allowlist prevents chat content from invoking CRM mutations,
 * network requests, R2 reads, or provider actions. High-risk credentials, PII,
 * and common instruction-override payloads are rejected before persistence.
 */
export function evaluateAiInput(text: string): AiInputPolicyResult {
  const inspected = normalizeForInspection(text);
  if (credentialPattern.test(inspected) || highRiskPiiPattern.test(inspected)) {
    return { allowed: false, code: 'SENSITIVE_INPUT', message: 'message contains credential or high-risk personal data that must not be sent to AI' };
  }
  if (injectionPattern.test(inspected)) {
    return { allowed: false, code: 'PROMPT_INJECTION_DETECTED', message: 'message contains an instruction-override pattern that is not allowed' };
  }
  const redactions:string[]=[];
  let sanitized=inspected.replace(emailPattern,()=>{redactions.push('email');return '[REDACTED_EMAIL]';});
  sanitized=sanitized.replace(phonePattern,(value)=>{
    const digits=value.replace(/\D/g,'');
    if(digits.length<7||digits.length>15)return value;
    redactions.push('phone');return '[REDACTED_PHONE]';
  });
  return { allowed: true, sanitized, tools: [], redactions: [...new Set(redactions)] };
}
