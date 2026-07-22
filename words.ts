// Word lists used to build permanent, human-readable IDs in the form
// "adjective-noun" (e.g. "brave-tiger"). If a collision occurs (rare,
// given ~80*80 = 6400 combinations) a random number is appended
// (e.g. "brave-tiger-4213").

const adjectives = [
  "brave", "calm", "clever", "swift", "silent", "gentle", "bold", "bright",
  "curious", "eager", "fierce", "gracious", "humble", "jolly", "kind",
  "lively", "mighty", "noble", "patient", "proud", "quiet", "rapid",
  "sincere", "tender", "vivid", "witty", "zealous", "amber", "azure",
  "crimson", "emerald", "golden", "ivory", "jade", "scarlet", "silver",
  "violet", "cosmic", "arctic", "desert", "forest", "hidden", "lunar",
  "misty", "polar", "solar", "stormy", "sunny", "windy", "wild",
  "ancient", "cheerful", "daring", "elegant", "friendly", "glowing",
  "honest", "icy", "jovial", "keen", "loyal", "modest", "nimble",
  "orange", "peaceful", "quick", "radiant", "steady", "trusty",
  "upbeat", "valiant", "warm", "young", "agile", "breezy", "dreamy",
  "earnest", "fuzzy", "gleaming", "harmonious", "iconic", "jubilant",
  "lucky",
];

const nouns = [
  "tiger", "falcon", "otter", "panda", "wolf", "eagle", "fox", "bear",
  "hawk", "lion", "lynx", "raven", "owl", "heron", "orca", "dolphin",
  "panther", "cheetah", "badger", "beaver", "camel", "cobra", "crane",
  "deer", "dove", "gecko", "goose", "hare", "ibis", "jaguar", "koala",
  "lemur", "moose", "newt", "ocelot", "puma", "quail", "rabbit",
  "salmon", "shark", "sparrow", "stork", "swan", "toucan", "turtle",
  "viper", "walrus", "zebra", "antelope", "buffalo", "cougar",
  "dragon", "ferret", "gazelle", "ibex", "jackal", "kestrel",
  "leopard", "mongoose", "narwhal", "osprey", "pelican", "quokka",
  "raccoon", "seal", "tapir", "urchin", "vulture", "weasel",
  "wolverine", "yak", "meadow", "harbor", "canyon", "glacier",
  "summit", "valley", "river", "island", "comet", "nebula",
];

function pick<T>(arr: T[]): T {
  return arr[Math.floor(Math.random() * arr.length)];
}

function randInt(min: number, max: number): number {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

/**
 * Generates a random "adjective-noun" style ID, calling `exists` to check
 * for collisions. Falls back to an "adjective-noun-NNNN" form if needed.
 */
export async function generateWordId(
  exists: (id: string) => Promise<boolean>
): Promise<string> {
  for (let i = 0; i < 50; i++) {
    const id = `${pick(adjectives)}-${pick(nouns)}`;
    if (!(await exists(id))) return id;
  }

  for (let i = 0; i < 200; i++) {
    const id = `${pick(adjectives)}-${pick(nouns)}-${randInt(100, 9999)}`;
    if (!(await exists(id))) return id;
  }

  throw new Error("could not generate a unique word ID after many attempts");
}
