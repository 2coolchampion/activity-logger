export const ownerCodePattern = /^[a-f0-9]{64}$/;
export const labelHasControlCharacters = /[\p{Cc}&&\p{ASCII}]/v;
export const encoder = new TextEncoder();

export function matchesOwnerCode(code: string, expected?: string) {
  return expected !== undefined && ownerCodePattern.test(expected) && ownerCodePattern.test(code)
    && crypto.subtle.timingSafeEqual(encoder.encode(code), encoder.encode(expected));
}

export async function ownerId(code: string) {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(code));
  return `owner-${btoa(String.fromCharCode(...new Uint8Array(digest)))}`;
}

export function escapeHtml(value: string) {
  return value.replace(/[&<>"']/g, (character) => `&#${character.charCodeAt(0)};`);
}
