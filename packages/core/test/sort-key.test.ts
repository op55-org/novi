import { describe, expect, it } from "vitest";
import {
  collectionRoutes,
  compareSortKeys,
  hasControlCharacters,
  MAX_SORT_KEY_BYTES,
  nameSortKey,
} from "../src/index.ts";

/** Names in the order the keys give them. */
const sorted = (names: readonly string[]) =>
  [...names].sort((a, b) => compareSortKeys(nameSortKey(a), nameSortKey(b)));

const bytes = (text: string) => new TextEncoder().encode(text).length;

describe("a name's sort key", () => {
  it.each([
    {
      what: "numbers by their value",
      order: ["Report 1", "Report 2", "Report 9", "Report 10", "Report 11", "Report 100"],
    },
    {
      what: "numbers past eight digits by their value",
      order: ["Batch 99999999", "Batch 100000000", "Batch 999999999", "Batch 1000000000"],
    },
    { what: "accents set aside", order: ["Adam", "Émile", "Eve", "Zoe", "Zoë Ł", "Zürich"] },
    { what: "case set aside", order: ["apple", "Banana", "cherry", "DATE"] },
    { what: "a shorter name before a longer one that starts with it", order: ["a", "a b", "ab"] },
    { what: "German", order: ["Strasse 1", "Straße 2", "Strasse 3"] },
    { what: "Greek", order: ["Άλφα", "βήτα", "Γάμμα", "δέλτα"] },
    { what: "Cyrillic", order: ["Анна", "борис", "Вера", "ёлка", "Жанна"] },
    { what: "Japanese, kana by their sound", order: ["あい", "かき", "がく", "さし"] },
    { what: "full-width digits as digits", order: ["Q2", "Ｑ１０"] },
  ])("orders $what", ({ order }) => {
    expect(sorted([...order].reverse())).toEqual(order);
    expect(sorted(order)).toEqual(order);
  });

  it("gives names that differ only by case or accent one order, by the name itself", () => {
    const names = ["émile", "Emile", "emile", "Émile", "EMILE"];
    const once = sorted(names);
    expect(sorted([...names].reverse())).toEqual(once);
    expect(once).toEqual(["EMILE", "Emile", "emile", "Émile", "émile"]);
    expect(nameSortKey("Report 07")).not.toBe(nameSortKey("Report 7"));
    expect(sorted(["Report 7", "Report 07", "Report 007"])).toEqual([
      "Report 007",
      "Report 07",
      "Report 7",
    ]);
  });

  it("is the same for the same text, and bounded however long or wide the name", () => {
    expect(nameSortKey("Orders by month")).toBe(nameSortKey("Orders by month"));
    for (const name of [
      "x".repeat(255),
      "€".repeat(255),
      "😀".repeat(127),
      "ﷺ".repeat(255),
      "9".repeat(255),
      "\u0001".repeat(255),
    ]) {
      expect(bytes(nameSortKey(name))).toBeLessThanOrEqual(MAX_SORT_KEY_BYTES);
    }
    // Whole characters only: a key never ends inside one.
    expect(nameSortKey("😀".repeat(200))).not.toMatch(/[\uD800-\uDBFF]$/);
  });

  it("compares as bytes do, beyond the Basic Multilingual Plane too", () => {
    expect(compareSortKeys("￿", "😀")).toBe(-1);
    expect(compareSortKeys("a", "a")).toBe(0);
    expect(compareSortKeys("a", "ab")).toBe(-1);
  });
});

/**
 * Lists in a dozen scripts, each in the order `Intl.Collator` gives for a
 * locale that writes it: a dictionary's order, which the key must give.
 */
const DICTIONARY: { script: string; locale: string; order: string[] }[] = [
  {
    script: "Devanagari",
    locale: "hi",
    order: [
      "कं",
      "कब",
      "कमल",
      "कलम",
      "क़लम",
      "काम",
      "किताब",
      "कू",
      "केला",
      "कौन",
      "क्षमा",
      "खाना",
      "गाय",
      "घर",
      "चाय",
    ],
  },
  {
    script: "Bengali",
    locale: "bn",
    order: ["কলম", "কাজ", "কিছু", "কুকুর", "কে", "কৈ", "কো", "কৌ", "ক্ষমা", "খাতা", "গান", "ঘর"],
  },
  {
    script: "Tamil",
    locale: "ta",
    order: [
      "கடல்",
      "கல்",
      "காடு",
      "கிளி",
      "கூடு",
      "கை",
      "கொடி",
      "கோழி",
      "சட்டை",
      "தமிழ்",
      "நாடு",
      "பால்",
      "மரம்",
      "யானை",
      "ரயில்",
    ],
  },
  {
    script: "Thai",
    locale: "th",
    order: ["กา", "ก่า", "กาง", "กิน", "ขา", "ข้าว", "คน", "งู", "จาน", "ช้าง", "นก", "ปลา", "ม้า"],
  },
  {
    script: "Arabic",
    locale: "ar",
    order: ["باب", "بيت", "تمر", "ثلج", "جمل", "حب", "خبز", "دار", "كِتاب", "كلب", "مدرسة", "يوم"],
  },
  {
    script: "Hebrew",
    locale: "he",
    order: ["אבא", "אמא", "בית", "גן", "דָּג", "הר", "ילד", "ספר", "שָׁלוֹם", "תורה"],
  },
  {
    script: "Hangul",
    locale: "ko",
    order: ["가", "가나", "각", "간", "개", "나", "다", "라면", "사람", "한국"],
  },
  {
    script: "kana",
    locale: "ja",
    order: [
      "アイ",
      "あお",
      "かき",
      "かく",
      "がく",
      "カケ",
      "さし",
      "ざし",
      "はは",
      "ばば",
      "ぱぱ",
      "ヒト",
    ],
  },
  {
    script: "Han, by radical and strokes",
    locale: "zh-u-co-unihan",
    order: ["一", "中", "二", "人", "大", "山", "日", "木", "水", "王"],
  },
  {
    script: "Greek",
    locale: "el",
    order: ["Άλφα", "βήτα", "Γάμμα", "δέλτα", "Έψιλον", "ζήτα", "Ήτα", "θήτα", "ωμέγα"],
  },
  {
    script: "Cyrillic",
    locale: "ru",
    order: [
      "Анна",
      "борис",
      "Вера",
      "ёлка",
      "ель",
      "Жанна",
      "иван",
      "июль",
      "йод",
      "кот",
      "юла",
      "яблоко",
    ],
  },
  {
    script: "Latin with accents",
    locale: "fr",
    order: [
      "Adam",
      "Åsa",
      "Çava",
      "Émile",
      "Eve",
      "Łódź",
      "Lyon",
      "Ñandú",
      "Nube",
      "Øre",
      "Oslo",
      "Straße",
      "Strasse 2",
      "Zoë",
      "Zürich",
    ],
  },
];

/**
 * Where Unicode's order is not the alphabet's, names come in Unicode's
 * order; docs/architecture.md ("Names in order") says so. Each case holds
 * the order the key gives and shows the dictionary's is another.
 */
const UNICODE_ORDER: { where: string; locale: string; key: string[] }[] = [
  {
    where: "Tamil: a consonant with a pulli after its vowels, and ற, ன, ழ, ள, வ in Unicode's order",
    locale: "ta",
    key: ["க", "கா", "க்", "னா", "றா", "லா", "ளா", "ழா", "வா"],
  },
  {
    where: "Thai: a vowel written before its consonant after every consonant",
    locale: "th",
    key: ["กา", "ขา", "เก", "แก", "โกง", "ไก่"],
  },
  {
    where: "Han in Chinese, by radical and strokes rather than reading",
    locale: "zh",
    key: ["一", "中", "二", "人", "大"],
  },
  {
    where: "Han in Japanese, by radical and strokes rather than reading",
    locale: "ja",
    key: ["一", "愛"],
  },
  {
    where: "Ukrainian: є, і, ї, ґ after я",
    locale: "uk",
    key: ["гора", "дім", "жук", "йод", "єнот", "ікра", "їжак", "ґанок"],
  },
  {
    where: "Swedish: å, ä, ö with a and o",
    locale: "sv",
    key: ["Adam", "Ärla", "Åsa", "Örn", "Zeta"],
  },
  {
    where: "Spanish: ñ with n",
    locale: "es",
    key: ["Ñandú", "Nube", "Oso"],
  },
  {
    where: "Arabic: the letters with hamza in Unicode's order",
    locale: "ar",
    key: ["آخر", "أب", "ؤ", "إبل", "ئ", "ابن"],
  },
];

describe("a name's sort key, in a dozen scripts", () => {
  it.each(DICTIONARY)("orders $script as a dictionary does ($locale)", ({ locale, order }) => {
    expect([...order].sort(new Intl.Collator(locale).compare)).toEqual(order);
    expect(sorted([...order].reverse())).toEqual(order);
    expect(sorted(order)).toEqual(order);
  });

  it("keeps vowel signs, which are letters, where accents are set aside", () => {
    expect(sorted(["कू", "कब", "काम", "कमल"])).toEqual(["कब", "कमल", "काम", "कू"]);
    expect(nameSortKey("काम")).not.toBe(nameSortKey("कम"));
    expect(nameSortKey("ก่า").split("\u0001")[0]).toBe(nameSortKey("กา").split("\u0001")[0]);
    expect(nameSortKey("йод").split("\u0001")[0]).not.toBe(nameSortKey("иод").split("\u0001")[0]);
  });

  it.each(UNICODE_ORDER)("orders $where", ({ locale, key }) => {
    expect(sorted([...key].reverse())).toEqual(key);
    expect([...key].sort(new Intl.Collator(locale).compare)).not.toEqual(key);
  });
});

describe("a name", () => {
  it("holds no control characters", () => {
    expect(hasControlCharacters("Orders\nby month")).toBe(true);
    expect(hasControlCharacters("Orders\u0085")).toBe(true);
    expect(hasControlCharacters("Orders by month")).toBe(false);
    const made = collectionRoutes.create.body?.safeParse({
      name: "\u0001".repeat(10),
      parentId: "00000000-0000-7000-8000-000000000010",
    });
    expect(made?.success).toBe(false);
    expect(made?.error?.issues[0]?.message).toBe(
      "A name cannot hold line breaks, tabs, or other control characters.",
    );
  });
});
