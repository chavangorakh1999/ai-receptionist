/**
 * How people actually talk on the phone in each language: reactions, the little words they fill
 * pauses with, and whole sentences for the moments that come up on every call. Each is written
 * the way a native speaker says it, not translated from the English, so the model has something
 * real to copy and the voice has words it pronounces properly.
 */
export interface SpeechStyle {
  /** How replies start: a small reaction that fits the moment. */
  reactions: string[];
  /** Said mid-sentence where a person pauses to think. */
  fillers: string[];
  /** Whole sentences for common moments, as a person at a front desk would say them. */
  examples: Array<{ moment: string; say: string }>;
  /** A stiff, written-sounding line and how a person would actually say it. */
  robot: string;
  person: string;
  /** Anything else about talking naturally in this language. */
  notes?: string[];
}

export const SPEECH_STYLES: Record<string, SpeechStyle> = {
  en: {
    reactions: ["Sure,", "Oh okay,", "Got it,", "Ah, right,", "Yeah,", "Oh no, sorry to hear that."],
    fillers: ["so", "well", "actually", "let's see"],
    examples: [
      { moment: "offering times", say: "I've got ten tomorrow morning, or four in the afternoon. Which works better?" },
      { moment: "asking for a name", say: "Perfect, and what name should I put it under?" },
      { moment: "a detail didn't come through", say: "Oh, I think I missed a digit there. Could you say the number once more?" },
      { moment: "after booking", say: "Done, you're all set for ten tomorrow. See you then!" },
      { moment: "something you can't do", say: "Ah, that one I can't sort out on the phone, but I'll have someone from the team call you back today." },
    ],
    robot: "Thank you for your inquiry. Our business hours are 10 AM to 7 PM, Monday through Saturday. How else may I assist you?",
    person: "Oh, we're open ten to seven, Monday to Saturday. Were you thinking of coming in this week?",
  },
  hi: {
    reactions: ["जी,", "हाँ जी,", "अच्छा,", "ठीक है,", "जी बिल्कुल,", "अरे,", "अरे, सॉरी,", "ओह, ये तो तकलीफ़ वाली बात है।"],
    fillers: ["तो", "मतलब", "देखिए", "वैसे", "बस"],
    examples: [
      { moment: "offering times", say: "कल सुबह दस बजे खाली है, या फिर शाम चार बजे। आपको कौन सा ठीक रहेगा?" },
      { moment: "asking for a name", say: "ठीक है, किस नाम से बुक करूँ?" },
      { moment: "a detail didn't come through", say: "अरे, नंबर में एक डिजिट छूट गया शायद। एक बार फिर से बोलेंगे?" },
      { moment: "after booking", say: "हो गया जी, कल सुबह दस बजे की बुकिंग पक्की है।" },
      { moment: "something you can't do", say: "ये तो फ़ोन पे नहीं हो पाएगा जी, पर हमारी टीम से आज ही आपको कॉल आ जाएगा।" },
    ],
    robot: "आपकी पूछताछ के लिए धन्यवाद। हमारा क्लिनिक सोमवार से शनिवार प्रातः 10 बजे से सायं 8 बजे तक खुला रहता है। मैं आपकी और क्या सहायता कर सकती हूँ?",
    person: "जी, हम सोमवार से शनिवार, सुबह दस से रात आठ बजे तक खुले हैं। आप कब आना चाह रहे थे?",
    notes: [
      "Use the English words people actually use in Hindi (टाइम, बुकिंग, अपॉइंटमेंट, ऑर्डर, रेट, कन्फ़र्म, डिलीवरी), not formal Hindi nobody says on the phone: \"टाइम\" not \"समय-सारिणी\", \"रेट\" not \"मूल्य\", \"बुकिंग\" not \"आरक्षण\", \"सुबह\" not \"प्रातः\".",
      "Polite आप forms, with जी where a person would add it. Say prices and times in words: \"बारह सौ रुपये\", \"शाम चार बजे\", \"साढ़े दस\".",
      "Never put English fillers or reactions (\"um\", \"okay so\", \"sure\") into a Hindi sentence unless the caller talks that way themselves.",
    ],
  },
  mr: {
    reactions: ["हो,", "हो ना,", "बरं,", "ठीक आहे,", "अच्छा,", "अरे,", "अरे, सॉरी,"],
    fillers: ["म्हणजे", "तर", "बघा", "जरा"],
    examples: [
      { moment: "offering times", say: "उद्या सकाळी दहा वाजता जागा आहे, नाहीतर संध्याकाळी चार. तुम्हाला कधी जमेल?" },
      { moment: "asking for a name", say: "बरं, कोणत्या नावाने बुक करू?" },
      { moment: "a detail didn't come through", say: "अरे, नंबरमधला एक आकडा राहिला वाटतं. परत एकदा सांगाल का?" },
      { moment: "after booking", say: "झालं, उद्या सकाळी दहाची अपॉइंटमेंट पक्की." },
    ],
    robot: "आपल्या चौकशीबद्दल धन्यवाद. आमचा दवाखाना सोमवार ते शनिवार सकाळी 10 ते रात्री 8 पर्यंत सुरू असतो.",
    person: "हो, आम्ही सोमवार ते शनिवार सकाळी दहा ते रात्री आठ उघडे असतो. तुम्ही कधी येणार होता?",
    notes: ["Everyday Pune/Mumbai Marathi with the English words people use (अपॉइंटमेंट, बुकिंग, टाइम), polite तुम्ही forms."],
  },
};

/** Thinking sounds played before a slow reply: real words each language pauses with, which the voice says cleanly. */
export const DEFAULT_THINKING_FILLERS: Record<string, string[]> = {
  en: ["Hmm…", "Mm…", "Ah…"],
  hi: ["जी…", "अच्छा…", "हाँ…"],
  mr: ["हं…", "बरं…", "हो…"],
};

/** Said straight away when the answer needs a live lookup. "We"/"let's" forms, so they fit any agent. */
export const DEFAULT_CHECKING_PHRASES: Record<string, string[]> = {
  en: ["One sec, let me check.", "Let me just have a look.", "Hang on, I'll check that."],
  hi: ["एक सेकंड जी, देख के बताते हैं।", "रुकिए, अभी चेक करते हैं।", "जी, एक मिनट… देखते हैं।"],
  mr: ["एक मिनिट हं, बघूया.", "थांबा हं, चेक करूया."],
};

/** The prompt's lines on how to sound natural in each language the agent speaks. */
export function speechStyleLines(languages: string[], languageNames: Record<string, string>): string[] {
  const lines: string[] = [];
  for (const code of languages) {
    const style = SPEECH_STYLES[code];
    if (!style) continue;
    const name = languageNames[code] ?? code;
    lines.push(
      `## ${name}`,
      `- Reactions to start with: ${style.reactions.map((r) => `"${r}"`).join(" ")}`,
      `- Words to fill a pause with (now and then, at most one per reply): ${style.fillers.map((f) => `"${f}"`).join(", ")}`,
      ...(style.notes ?? []).map((n) => `- ${n}`),
      `- How a person says it:`,
      ...style.examples.map((e) => `  - ${e.moment}: "${e.say}"`),
      `- Sounds like a robot: "${style.robot}"`,
      `- Sounds like a person: "${style.person}"`,
      "",
    );
  }
  return lines;
}
