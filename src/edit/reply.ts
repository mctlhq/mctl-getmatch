// The language of the model's one-line reply. "The language of the request" in
// the system prompt was not enough: an English request got a Russian reply, so
// the language is decided here and named. The site speaks English and Russian.
export function replyLanguage(prompt: string): string {
  return /\p{Script=Cyrillic}/u.test(prompt) ? "Russian" : /^[\p{Script=Latin}\P{L}]*$/u.test(prompt) ? "English" : "the language of the request";
}

export const editRequest = (surface: unknown, prompt: string): string =>
  `Current surface:\n${JSON.stringify(surface)}\n\nRequest: ${prompt}\n\nWrite "reply" in ${replyLanguage(prompt)}.`;
