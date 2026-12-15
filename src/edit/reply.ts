// The language of the model's one-line reply. "The language of the request" in
// the system prompt was not enough: an English request got a Russian reply, so
// the language is decided here and named. Prompts arrive in English or Russian.
export function replyLanguage(prompt: string): string {
  const words = prompt.match(/\p{L}+/gu) ?? [];
  const cyrillic = words.filter((w) => /\p{Script=Cyrillic}/u.test(w)).length;
  // One Russian name in an English request does not make it Russian, and tech
  // names in a Russian request ("Покажи Python и Go") do not make it English.
  if (cyrillic && (cyrillic * 2 >= words.length || /\p{Script=Cyrillic}/u.test(words[0]!))) return "Russian";
  return words.every((w) => /^[\p{Script=Latin}\p{Script=Cyrillic}]+$/u.test(w)) ? "English" : "the language of the request";
}

export const editRequest = (surface: unknown, prompt: string): string =>
  `Current surface:\n${JSON.stringify(surface)}\n\nRequest: ${prompt}\n\nWrite "reply" in ${replyLanguage(prompt)}.`;
