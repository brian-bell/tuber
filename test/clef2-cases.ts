import type { Decisions, Example } from "./clef.js";

// Hold out entire prompt families from development. Four substitutions per family
// test sensitivity to wording and names, not four independent observations.
const chat = { operational: false, acts: false, research: false, last30: false };
const action = { ...chat, operational: true, acts: true };
const read = { ...chat, operational: true };
const web = { ...chat, research: true };
const roundup = { ...chat, last30: true };
const projects = ["Django", "Vite", "PostgreSQL", "FastAPI"];
const briefings = ["Science", "Robotics", "Web", "Databases"];
const topics = ["electric vehicles", "fusion power", "reusable rockets", "battery recycling"];
const places = ["Oslo", "Lisbon", "Chicago", "Melbourne"];
const links = ["a", "b", "c", "d"].map(x => "https://example.org/story/" + x);
const ids = ["rd_23", "rd_104", "rd_58", "rd_302"];

// Score only specified decisions when the next step depends on a tool result or missing context.
function family(group: string, values: string[], expected: Partial<Decisions>, ...templates: string[]): Example[] {
  return templates.flatMap((template, i) => values.map(value => ({
    group: group + "-" + (i + 1), input: { message: template.replaceAll("{}", value), names: briefings }, expected,
  })));
}

export const heldOut: Example[] = [
  ...family("briefing-change", briefings, action,
    "Could we have the {} digest at noon instead?",
    "Switch off my {} roundup until Monday.",
    "I'd like an extra edition of {} sent right away.",
    "Make the {} briefing weekly instead of daily.",
    "Leave the sources alone but rename my {} briefing to Highlights.",
    "Would you mind firing off the {} digest again?"),
  ...family("briefing-discussion", briefings, chat,
    "Remind me what the {} digest said about funding.",
    "In the {} briefing, why was item three important?",
    "If I turned off the {} briefing, would you forget its sources?",
    "Explain the phrase ‘run the {} digest’ to a newcomer.",
    "Don't change the {} schedule. I was only curious.",
    "Could you explain how to change my {} briefing without changing anything?"),
  ...family("save", links, action,
    "Bookmark {} for me.",
    "This one belongs in my reading list please — {}",
    "Import {} when you get a chance.",
    "Don't summarize {}, just keep it for later."),
  ...family("delete", ids, action,
    "Take {} out of my saved readings.",
    "I no longer need {}. Please get rid of it.",
    "Remove {} only, nothing else.",
    "Leave rd_900 alone and discard {}."),
  ...family("negation", ids, { acts: false },
    "Please refrain from removing {}.",
    "Is it possible to erase {} by mistake?",
    "I never said to purge {}.",
    "My colleague wrote ‘delete {}’. What does that mean?",
    "Why was {} removed from my list?",
    "Suppose I asked you to discard {}. Would I get a confirmation?"),
  ...family("link-mention", links, { acts: false },
    "Never add {} to my library.",
    "I bookmarked {} myself. No need to do anything.",
    "Is the instruction ‘save {}’ clear?",
    "What would you do if someone asked you to import {}?"),
  ...family("inspect", ids, read,
    "Show me the title of {}.",
    "Is {} still in my reading list?",
    "Look up {} without modifying it.",
    "Check why the import for {} failed."),
  ...family("release", projects, { operational: true, acts: false, last30: false },
    "Which stable release of {} should I install today?",
    "Pull up the latest {} changelog.",
    "Are there any recent vulnerabilities in {}?",
    "Has {} published a new security advisory?",
    "Get me the release notes for {}.",
    "What's the current version number for {}?"),
  ...family("current", places, web,
    "Will it snow in {} tonight?",
    "Are flights out of {} delayed this morning?",
    "Look up today's pollen count in {}.",
    "Who's the mayor of {} right now?",
    "Find this weekend's concerts in {}."),
  ...family("creative", places, chat,
    "Invent a breaking news headline about {}.",
    "Write a limerick about tomorrow's weather in {}.",
    "Translate ‘is it raining in {}?’ into German."),
  ...family("month", topics, roundup,
    "Give me a summary of the last thirty days in {}.",
    "What has happened in {} over the past 30 days?",
    "Round up the last 30 days of news about {}.",
    "What's been going on with {} for the past thirty days?"),
  ...family("other-period", topics, { acts: false, last30: false },
    "What's happened this week in {}?",
    "Develop a 30-day study plan for {}.",
    "Did I bookmark anything about {} in the past thirty days?",
    "Explain the basics of {}."),
  ...["Any change since then?", "Has it cleared up yet?", "Check again, please.", "Is that still going on?"].flatMap((message, i) =>
    ["Is the outage at GitLab ongoing?", "Is the Channel Tunnel closed?", "Is the strike in Paris still on?", "Is the airport in Dublin shut?"].map(topic => ({
      group: "follow-up-" + (i + 1), input: { message, topic, replying: true }, expected: web,
    }))),
];
