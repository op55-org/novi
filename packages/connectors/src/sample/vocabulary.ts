/**
 * The words the sample business is made of. Names are common given names
 * and family names combined at random, so no row stands for a real person;
 * products are generic goods; there are no brands or companies.
 */

// biome-ignore format: a word list reads best packed
export const FIRST_NAMES = [
  "Amara", "Aiden", "Sofia", "Mateo", "Yuki", "Liam", "Priya", "Noah", "Fatima", "Lucas", "Chloe",
  "Ethan", "Zara", "Mia", "Omar", "Isla", "Hiro", "Emma", "Arjun", "Lena", "Diego", "Nora", "Kai",
  "Ava", "Tariq", "Elena", "Jonas", "Maya", "Samuel", "Leila", "Felix", "Ingrid", "Rafael", "Hana",
  "Oliver", "Aisha", "Theo", "Camila", "Ravi", "Freya", "Hugo", "Mei", "Nikolai", "Grace", "Kwame",
  "Lucia", "Anders", "Nadia", "Caleb", "Rosa", "Emil", "Yara", "Daniel", "Inès", "Kenji", "Clara",
  "Malik", "Julia", "Tomás", "Asha", "Leo", "Sienna", "Ibrahim", "Eva", "Mason", "Amélie",
  "Arturo", "Zoe", "Sven", "Layla", "Gabriel", "Naomi", "Luca", "Ruby", "André", "Keiko", "Marcus",
  "Elif", "Finn", "Valentina", "João", "Olivia", "Henrik", "Ama", "Victor", "Lily", "Santiago",
  "Anya", "Benjamin", "Sara", "Matteo", "Chiara", "Pavel", "Esme", "Oscar", "Lucy", "Dmitri",
  "Alba", "Jack", "Soren",
];

// biome-ignore format: a word list reads best packed
export const LAST_NAMES = [
  "Okafor", "Lindqvist", "Moreau", "Tanaka", "Haddad", "Novak", "Fernandes", "Kowalski", "Brennan",
  "Achterberg", "Rossi", "Nakamura", "Silva", "Hughes", "Petrov", "Dubois", "Mensah", "Larsen",
  "García", "Chen", "Schmidt", "Patel", "O'Connor", "Johansson", "Costa", "Yılmaz", "Murphy",
  "Bauer", "Kim", "Romero", "Walsh", "Ivanova", "Nguyen", "Fischer", "Ahmed", "Bianchi", "Sato",
  "Andersen", "Reyes", "Kaur", "Müller", "Laurent", "Popescu", "Hoffman", "Ortiz", "Bergström",
  "Mazur", "Adeyemi", "Clarke", "Varga", "Rahman", "Weber", "Santos", "Lemaire", "Kovač", "Duarte",
  "Holm", "Abe", "Morales", "Fitzgerald", "Ito", "Kruger", "Navarro", "Sandoval", "Takahashi",
  "Quinn", "Moretti", "Eriksen", "Banda", "Herrera",
];

/** Domains reserved for examples (RFC 2606), so no address can reach anyone. */
export const EMAIL_DOMAINS = ["example.com", "example.net", "example.org"];

/** Countries, how many customers come from each, and their cities. */
export const COUNTRIES: readonly (readonly [string, number, readonly string[]])[] = [
  [
    "United States",
    30,
    [
      "New York",
      "Los Angeles",
      "Chicago",
      "Houston",
      "Seattle",
      "Denver",
      "Boston",
      "Austin",
      "Portland",
      "Atlanta",
    ],
  ],
  ["United Kingdom", 12, ["London", "Manchester", "Birmingham", "Leeds", "Glasgow", "Bristol"]],
  ["Germany", 10, ["Berlin", "Munich", "Hamburg", "Cologne", "Frankfurt"]],
  ["Canada", 8, ["Toronto", "Vancouver", "Montreal", "Calgary", "Ottawa"]],
  ["France", 7, ["Paris", "Lyon", "Marseille", "Toulouse", "Bordeaux"]],
  ["Australia", 6, ["Sydney", "Melbourne", "Brisbane", "Perth"]],
  ["Netherlands", 5, ["Amsterdam", "Rotterdam", "Utrecht"]],
  ["Spain", 5, ["Madrid", "Barcelona", "Valencia", "Seville"]],
  ["Italy", 4, ["Rome", "Milan", "Turin", "Florence"]],
  ["Sweden", 3, ["Stockholm", "Gothenburg", "Malmö"]],
  ["Japan", 3, ["Tokyo", "Osaka", "Kyoto"]],
  ["Brazil", 3, ["São Paulo", "Rio de Janeiro", "Belo Horizonte"]],
  ["India", 2, ["Mumbai", "Bengaluru", "Delhi"]],
  ["Ireland", 2, ["Dublin", "Cork", "Galway"]],
];

/** A category: its goods, their price range, and how its sales move through the year (by month, January first). */
export interface CategoryWords {
  name: string;
  share: number;
  goods: readonly string[];
  price: readonly [number, number];
  season: readonly number[];
}

export const CATEGORIES: readonly CategoryWords[] = [
  {
    name: "Kitchen",
    share: 24,
    goods: [
      "Pour-Over Coffee Set",
      "Cast Iron Skillet",
      "Chef's Knife",
      "Bamboo Cutting Board",
      "Ceramic Mixing Bowls",
      "Glass Storage Jars",
      "Espresso Cups",
      "Stoneware Mug",
      "Olive Wood Spoon Set",
      "French Press",
      "Salad Spinner",
    ],
    price: [9, 89],
    season: [1, 0.95, 1, 1, 1.05, 1, 0.95, 0.95, 1, 1.05, 1.15, 1.3],
  },
  {
    name: "Home",
    share: 22,
    goods: [
      "Linen Throw Pillow",
      "Wool Blanket",
      "Scented Candle",
      "Ceramic Vase",
      "Table Lamp",
      "Wall Clock",
      "Cotton Bath Towel",
      "Woven Basket",
      "Picture Frame",
      "Doormat",
    ],
    price: [12, 129],
    season: [0.95, 0.95, 1.05, 1.05, 1, 0.95, 0.9, 0.95, 1, 1.05, 1.2, 1.25],
  },
  {
    name: "Outdoors",
    share: 16,
    goods: [
      "Trail Daypack",
      "Insulated Water Bottle",
      "Camping Lantern",
      "Hammock",
      "Folding Stool",
      "Rain Jacket",
      "Picnic Blanket",
      "Trekking Poles",
      "Sleeping Pad",
    ],
    price: [14, 159],
    season: [0.55, 0.6, 0.85, 1.1, 1.4, 1.6, 1.65, 1.45, 1.05, 0.8, 0.75, 0.8],
  },
  {
    name: "Electronics",
    share: 15,
    goods: [
      "Wireless Charger",
      "Bluetooth Speaker",
      "Wireless Earbuds",
      "USB-C Hub",
      "Portable Power Bank",
      "Smart Plug",
      "LED Desk Lamp",
      "Mechanical Keyboard",
    ],
    price: [15, 179],
    season: [0.9, 0.85, 0.9, 0.9, 0.95, 0.95, 0.95, 1, 1, 1.05, 1.5, 1.8],
  },
  {
    name: "Stationery",
    share: 13,
    goods: [
      "Dot Grid Notebook",
      "Fountain Pen",
      "Desk Planner",
      "Washi Tape Set",
      "Leather Journal",
      "Watercolor Pencils",
      "Brass Paper Clips",
      "Sticky Notes",
    ],
    price: [4, 49],
    season: [1.2, 0.95, 0.9, 0.9, 0.85, 0.85, 0.95, 1.4, 1.5, 1, 0.95, 1.1],
  },
  {
    name: "Apparel",
    share: 10,
    goods: [
      "Merino Beanie",
      "Cotton Socks 3-Pack",
      "Canvas Tote Bag",
      "Knit Scarf",
      "Linen Apron",
      "Fleece Gloves",
    ],
    price: [9, 69],
    season: [1.35, 1.2, 0.95, 0.85, 0.75, 0.7, 0.7, 0.75, 0.95, 1.2, 1.45, 1.6],
  },
];

export const VARIANTS = [
  "Sage",
  "Charcoal",
  "Sand",
  "Navy",
  "Terracotta",
  "Ivory",
  "Forest",
  "Slate",
];

/** Plans customers are on, and how many choose each. */
export const PLANS: readonly (readonly [string, number])[] = [
  ["Free", 62],
  ["Plus", 28],
  ["Premium", 10],
];

/** Review comments by rating. */
export const COMMENTS: Record<number, readonly string[]> = {
  5: [
    "Absolutely love it.",
    "Exactly as described, and it arrived quickly.",
    "Great quality for the price.",
    "Bought a second one as a gift.",
    "Better than I expected.",
    "Beautifully made. Would order again.",
  ],
  4: [
    "Very nice, just a little smaller than I imagined.",
    "Good quality. Shipping took a few days longer than promised.",
    "Does the job well.",
    "Pretty happy with it overall.",
    "Nice, though the color is slightly darker than in the photos.",
  ],
  3: [
    "It's fine, nothing special.",
    "Okay for the price.",
    "The color is a bit different from the photos.",
    "Works, but the finish could be better.",
  ],
  2: [
    "Not great. It started to wear after a few weeks.",
    "Smaller than it looks in the pictures.",
    "Arrived late and the box was damaged.",
  ],
  1: [
    "Broke within a week.",
    "Not as described. I sent it back.",
    "Disappointed with the quality.",
  ],
};
