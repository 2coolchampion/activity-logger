import assert from 'node:assert/strict';

export function deviceAction(html, action, device) {
  const form = [...html.matchAll(/<form method="post">([\s\S]*?)<\/form>/g)].map((match) => match[1])
    .find((contents) => contents.includes(`value="${device}"`) && contents.includes(`value="${action}"`));
  assert.ok(form, `Missing ${action} form`);
  return Object.fromEntries([...form.matchAll(/name="([^" ]+)" value="([^" ]+)"/g)].map((match) => match.slice(1)));
}
