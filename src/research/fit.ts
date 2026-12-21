// A lookup's answer for a caller that sends it as one message: the lookup fits its own checked statements and source entries to the
// room it was given, so no layer after it has to cut or re-read printed text.
export const ONE_MESSAGE = 4096;

export const NO_FIT = "The checked answer was too long to send in one message, so I sent none of it.";

export const leftOut = (n: number, what: "statement" | "page" | "item"): string => `${n} more ${what}${n === 1 ? " was" : "s were"} left out to fit one message.`;
