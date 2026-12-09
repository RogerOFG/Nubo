export function isCodexQuestion(tool: string): boolean {
  return ["request_user_input", "request_user_input_async", "functions.request_user_input", "functions.request_user_input_async"].includes(tool);
}

export function questionText(input: Record<string, unknown>): string {
  if (!Array.isArray(input.questions)) return "";
  return input.questions.slice(0, 3).flatMap((question) => {
    if (!question || typeof question !== "object") return [];
    const value = question.question ?? question.title;
    return typeof value === "string" && value.trim() ? [value.trim()] : [];
  }).join("\n\n").slice(0, 1600);
}

/** Only the app's explicit question-answer envelope closes an asynchronous question. */
export function answeredQuestionIds(prompt: string): string[] {
  const text = prompt.split("<send_user_message_question_reply>")[1]?.split("</send_user_message_question_reply>")[0];
  if (!text) return [];
  try {
    const replies: unknown = JSON.parse(text);
    return Array.isArray(replies) ? replies.flatMap((reply) => {
      if (typeof reply?.questionItemId !== "string") return [];
      try {
        const key = JSON.parse(reply.questionItemId);
        return Array.isArray(key) && typeof key[1] === "string" ? [key[1]] : [];
      } catch { return []; }
    }) : [];
  } catch { return []; }
}
