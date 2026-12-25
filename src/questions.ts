import type { PendingQuestion } from "./t3.ts";

export type QuestionAnswerValue = string | string[];

export type ParsedQuestionAnswers =
  | { readonly ok: true; readonly answers: Record<string, QuestionAnswerValue> }
  | { readonly ok: false; readonly error: string };

export function formatPendingQuestions(
  questions: ReadonlyArray<PendingQuestion>,
  link: string,
): string {
  if (questions.length === 0) return `Needs input. Answer in T3 Code: ${link}`;
  const blocks = questions.map((question, index) => {
    const prefix = questions.length > 1 ? `Q${index + 1}. ` : "";
    const heading =
      question.header && question.header.toLowerCase() !== "question"
        ? `**${prefix}${question.header}**: ${question.question}`
        : `**${prefix}${question.question}**`;
    if (question.options.length === 0) return heading;
    const options = question.options.map((option, optionIndex) => {
      const desc =
        option.description && option.description.trim() !== option.label.trim()
          ? `: ${option.description.trim()}`
          : "";
      return `${optionIndex + 1}. **${option.label}**${desc}`;
    });
    return `${heading}\n${options.join("\n")}`;
  });

  const hint =
    questions.length > 1
      ? `Reply in this thread with ${questions.length} lines, one answer or option number per line. Or answer in T3 Code: ${link}`
      : questions[0]!.multiSelect
        ? `Reply in this thread with option numbers separated by commas, for example \`1, 2\`, or your own answer. Or answer in T3 Code: ${link}`
        : questions[0]!.options.length > 0
          ? `Reply in this thread with an option number or your own answer. Or answer in T3 Code: ${link}`
          : `Reply in this thread with your answer, or answer in T3 Code: ${link}`;

  return `The agent has a question:\n\n${blocks.join("\n\n")}\n\n${hint}`;
}

function matchOption(question: PendingQuestion, token: string): string | undefined {
  const cleaned = token.trim();
  if (cleaned === "") return undefined;
  const numMatch = /^#?(\d+)\.?$/.exec(cleaned);
  if (numMatch !== null) {
    const index = Number.parseInt(numMatch[1] ?? "", 10) - 1;
    const option = question.options[index];
    if (option !== undefined) return option.value ?? option.label;
    return undefined;
  }
  const lower = cleaned.toLowerCase();
  const byValue = question.options.find(
    (option) => option.value !== undefined && option.value.toLowerCase() === lower,
  );
  if (byValue !== undefined) return byValue.value ?? byValue.label;
  const byLabel = question.options.find((option) => option.label.toLowerCase() === lower);
  if (byLabel !== undefined) return byLabel.value ?? byLabel.label;
  return undefined;
}

function resolveOneAnswer(
  question: PendingQuestion,
  raw: string,
): { readonly ok: true; readonly value: QuestionAnswerValue } | { readonly ok: false; readonly error: string } {
  const trimmed = raw.trim();
  if (trimmed === "") return { ok: false, error: "Reply with an answer or option number." };

  if (question.multiSelect) {
    const parts = trimmed
      .split(/[,;\n]+/)
      .map((part) => part.trim())
      .filter(Boolean);
    const matched = parts.map((part) => matchOption(question, part));
    if (matched.length > 0 && matched.every((entry): entry is string => entry !== undefined)) {
      return { ok: true, value: [...new Set(matched)] };
    }
    if (question.allowCustomAnswer === false) {
      return {
        ok: false,
        error: `Pick option numbers between 1 and ${question.options.length}, separated by commas.`,
      };
    }
    return { ok: true, value: trimmed };
  }

  const matched = matchOption(question, trimmed);
  if (matched !== undefined) return { ok: true, value: matched };
  if (question.allowCustomAnswer === false && question.options.length > 0) {
    return {
      ok: false,
      error: `Pick one of the offered options (1 to ${question.options.length}).`,
    };
  }
  return { ok: true, value: trimmed };
}

export function parseQuestionAnswers(
  text: string,
  questions: ReadonlyArray<PendingQuestion>,
): ParsedQuestionAnswers {
  if (questions.length === 0) return { ok: false, error: "There is no pending question to answer." };
  if (questions.length === 1) {
    const question = questions[0]!;
    const resolved = resolveOneAnswer(question, text);
    if (!resolved.ok) return resolved;
    return { ok: true, answers: { [question.id]: resolved.value } };
  }

  const lines = text
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length !== questions.length) {
    return {
      ok: false,
      error: `There are ${questions.length} questions. Reply with ${questions.length} lines, one answer per line.`,
    };
  }
  const answers: Record<string, QuestionAnswerValue> = {};
  for (let index = 0; index < questions.length; index += 1) {
    const question = questions[index]!;
    const resolved = resolveOneAnswer(question, lines[index]!);
    if (!resolved.ok) {
      return { ok: false, error: `Question ${index + 1}: ${resolved.error}` };
    }
    answers[question.id] = resolved.value;
  }
  return { ok: true, answers };
}
