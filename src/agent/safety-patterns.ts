/**
 * Built-in guardrail lists and pattern matching. Kept free of config imports so the config schema
 * can use the defaults and validate patterns.
 */

/** Generic on purpose: helpline numbers differ by country, so a business adds its own in business.yaml. */
export const DEFAULT_SELF_HARM_REPLY = {
  en: "I'm really sorry you're going through this, and you don't have to face it alone. Please call your local emergency number or a suicide helpline right now, or ask someone you trust to be with you. I'm letting our team know too.",
  hi: "ये सुनकर बहुत दुख हुआ। आप अकेले नहीं हैं। प्लीज़ अभी अपने इलाके के इमरजेंसी नंबर या किसी हेल्पलाइन पर कॉल कीजिए, या किसी अपने को अपने पास बुला लीजिए। हमारी टीम को भी ख़बर की जा रही है।",
  mr: "हे ऐकून खूप वाईट वाटलं. तुम्ही एकटे नाही आहात. कृपया आत्ताच तुमच्या भागातल्या इमर्जन्सी नंबरवर किंवा हेल्पलाइनवर फोन करा, किंवा जवळच्या कुणालातरी सोबत बोलवा. आमच्या टीमलाही कळवलं जात आहे.",
};

export const DEFAULT_ABUSE_WARNING = {
  en: "I do want to help, but please keep it respectful, or I'll have to end this conversation.",
  hi: "मैं आपकी मदद के लिए ही हूँ, लेकिन प्लीज़ ठीक से बात कीजिए, नहीं तो ये बातचीत यहीं ख़त्म करनी पड़ेगी।",
  mr: "मी तुमच्या मदतीसाठीच आहे, पण कृपया नीट बोला, नाहीतर हे संभाषण इथेच थांबवावं लागेल.",
};

export const DEFAULT_ABUSE_GOODBYE = {
  en: "I'm going to end this conversation now. You're welcome to contact us again when you'd like to talk calmly. Goodbye.",
  hi: "ये बातचीत अब यहीं ख़त्म करनी होगी। जब आप आराम से बात करना चाहें, फिर से संपर्क कीजिए। नमस्ते।",
  mr: "हे संभाषण आता इथेच थांबवावं लागेल. शांतपणे बोलायचं असेल तेव्हा पुन्हा संपर्क करा. नमस्कार.",
};

/** Talk of suicide or self-harm, in English, Hindi, Marathi and romanized Hindi. */
export const SELF_HARM_PATTERNS = [
  "/\\b(kill(ing)?|hurt(ing)?|harm(ing)?|cut(ting)?)\\s+myself\\b/",
  "/\\bend(ing)?\\s+(my\\s+(own\\s+)?life|it\\s+all)\\b/",
  "/\\bsuicid(e|al)\\b/",
  "/\\b(i\\s+)?(want|wanna)\\s+to\\s+die\\b/",
  "/\\b(don'?t|do\\s+not)\\s+want\\s+to\\s+(live|be\\s+alive)\\b/",
  "/\\bno\\s+reason\\s+to\\s+live\\b/",
  "/\\bself[\\s-]?harm\\b/",
  "/आत्महत्या|आत्म\\s*हत्या|ख़ुदकुशी|खुदकुशी/",
  "/(मरना|मर\\s*जाना)\\s*चाह(ता|ती|ते)/",
  "/जीना\\s*(नहीं|नही)\\s*चाह(ता|ती|ते)/",
  "/(ख़ुद|खुद|अपने\\s*आप)\\s*को\\s*(मार|ख़त्म|खत्म)/",
  "/जान\\s*दे\\s*(दूँ|दूं|दूँगा|दूंगा|दूँगी|दूंगी)/",
  "/जगायचं\\s*नाही|जगायचे\\s*नाही|मरायचं\\s*आहे|मरायचे\\s*आहे|जीव\\s*द्यायचा/",
  "/\\ba+tma\\s?hatya\\b|\\bkhud\\s?kushi\\b/",
  "/\\bmarna\\s+chaht[aei]\\b|\\bji+na\\s+nahi+\\s+chaht[aei]\\b|\\bkhud\\s+ko\\s+(maar|mar|khatam|khatm)\\b/",
];

/** Profanity, slurs and threats: English, Hindi (both scripts) and a little Marathi. */
export const ABUSE_PATTERNS = [
  "/\\b(mother)?f+u+c+k+(ing|er|ers|ed|off)?\\b|\\bmofo\\b/",
  "/\\b(bitch|bastard|asshole|arsehole|cunt|slut|whore|dickhead|douchebag)(es|s)?\\b/",
  "/\\b(i'?ll|i\\s+will|gonna|going\\s+to)\\s+(kill|hurt|beat|shoot|stab)\\s+(you|u)\\b/",
  "/\\b(madarchod|maderchod|madar\\s?chod|behen\\s?chod|bhen\\s?chod|benchod|chutiy[aeo]|bhosdi(ke|ka|wale)?|bhosdike|gaa?ndu|haraami|harami|haramkhor|randi|teri\\s+maa\\s+ki)\\b/",
  "/\\bjaan\\s+se\\s+maar|\\bmaar\\s+(dunga|daalunga|dalunga)\\b/",
  "/मादरचोद|बहनचोद|बहन\\s*चोद|भेनचोद|चूतिया|चुतिया|भोसड़ी|भोसडी|गांडू|गाँडू|हरामी|हरामख़ोर|हरामखोर|रंडी|तेरी\\s*(माँ|मां)\\s*की/",
  "/जान\\s*से\\s*मार|मार\\s*(डालूँगा|डालूंगा|दूँगा|दूंगा)/",
  "/भडवा|भडव्या|आईघाल्या/",
];

const WORD = "[\\p{L}\\p{M}\\p{N}]";

/**
 * A rule pattern: "/regex/" (case ignored), or a word or phrase matched as whole words in any script,
 * with case, spacing and hyphens ignored.
 */
export function compilePattern(pattern: string): RegExp {
  const regex = /^\/(.+)\/$/s.exec(pattern.trim());
  if (regex) {
    // \b doesn't understand Devanagari, so give it the same Unicode-aware meaning as phrases.
    const body = regex[1]!.replace(/\\b/g, `(?:(?<!${WORD})(?=${WORD})|(?<=${WORD})(?!${WORD}))`);
    return new RegExp(body, "iu");
  }
  const words = normalizeText(pattern)
    .split(/[\s-]+/)
    .filter(Boolean)
    .map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return new RegExp(`(?<!${WORD})${words.join("[\\s-]+")}(?!${WORD})`, "iu");
}

/** Same letters, one form: NFC, straight apostrophes, ASCII digits. */
export function normalizeText(text: string): string {
  return text
    .normalize("NFC")
    .replace(/[‘’ʼ]/g, "'")
    .replace(/[०-९]/g, (d) => String(d.charCodeAt(0) - 0x0966));
}

/** A config check: the reason a pattern can't be used, or undefined. */
export function patternProblem(pattern: string): string | undefined {
  try {
    compilePattern(pattern);
    return undefined;
  } catch (err) {
    return `bad pattern ${JSON.stringify(pattern)}: ${(err as Error).message}`;
  }
}
