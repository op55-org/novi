/**
 * The countries and territories a column may name, by the codes and names
 * people write them in: ISO 3166-1's two and three letters, the English
 * name, and other names in use (a former name, a statistics office's
 * "Korea, Rep.", the short form the world's outlines carry). A place too
 * small for those outlines has the degrees north and east it stands at.
 *
 * One line each: `two letters, three letters, names parted by |, @north,east`.
 */
const COUNTRIES = `
AD AND Andorra @42.5,1.5
AE ARE United Arab Emirates|UAE|Emirates
AF AFG Afghanistan
AG ATG Antigua and Barbuda|Antigua @17.1,-61.8
AI AIA Anguilla @18.2,-63.1
AL ALB Albania
AM ARM Armenia
AO AGO Angola
AR ARG Argentina
AS ASM American Samoa @-14.3,-170.7
AT AUT Austria
AU AUS Australia
AW ABW Aruba @12.5,-70
AX ALA Åland Islands|Åland @60.2,20
AZ AZE Azerbaijan
BA BIH Bosnia and Herzegovina|Bosnia and Herz.|Bosnia
BB BRB Barbados @13.2,-59.5
BD BGD Bangladesh
BE BEL Belgium
BF BFA Burkina Faso
BG BGR Bulgaria
BH BHR Bahrain @26,50.5
BI BDI Burundi
BJ BEN Benin
BL BLM Saint Barthélemy|Saint Barts @17.9,-62.8
BM BMU Bermuda @32.3,-64.8
BN BRN Brunei|Brunei Darussalam
BO BOL Bolivia|Plurinational State of Bolivia
BQ BES Bonaire, Sint Eustatius and Saba|Caribbean Netherlands|Bonaire @12.2,-68.3
BR BRA Brazil
BS BHS Bahamas
BT BTN Bhutan
BW BWA Botswana
BY BLR Belarus
BZ BLZ Belize
CA CAN Canada
CC CCK Cocos (Keeling) Islands|Cocos Islands @-12.2,96.8
CD COD Democratic Republic of the Congo|DR Congo|DRC|Congo-Kinshasa|Zaire
CF CAF Central African Republic
CG COG Congo|Republic of the Congo|Congo-Brazzaville
CH CHE Switzerland
CI CIV Côte d'Ivoire|Ivory Coast
CK COK Cook Islands @-21.2,-159.8
CL CHL Chile
CM CMR Cameroon
CN CHN China|People's Republic of China|Mainland China
CO COL Colombia
CR CRI Costa Rica
CU CUB Cuba
CV CPV Cabo Verde|Cape Verde @15.1,-23.6
CW CUW Curaçao @12.2,-69
CX CXR Christmas Island @-10.5,105.7
CY CYP Cyprus
CZ CZE Czechia|Czech Republic
DE DEU Germany|Federal Republic of Germany
DJ DJI Djibouti
DK DNK Denmark
DM DMA Dominica @15.4,-61.4
DO DOM Dominican Republic
DZ DZA Algeria
EC ECU Ecuador
EE EST Estonia
EG EGY Egypt|Arab Republic of Egypt
EH ESH Western Sahara|W. Sahara
ER ERI Eritrea
ES ESP Spain
ET ETH Ethiopia
FI FIN Finland
FJ FJI Fiji
FK FLK Falkland Islands|Falkland Islands (Malvinas)
FM FSM Micronesia|Federated States of Micronesia|Micronesia, Fed. Sts. @6.9,158.2
FO FRO Faroe Islands|Faeroe Islands @62,-6.9
FR FRA France
GA GAB Gabon
GB GBR United Kingdom|UK|Great Britain|Britain|United Kingdom of Great Britain and Northern Ireland
GD GRD Grenada @12.1,-61.7
GE GEO Georgia
GF GUF French Guiana @4,-53.1
GG GGY Guernsey @49.5,-2.6
GH GHA Ghana
GI GIB Gibraltar @36.1,-5.4
GL GRL Greenland
GM GMB Gambia
GN GIN Guinea
GP GLP Guadeloupe @16.2,-61.6
GQ GNQ Equatorial Guinea|Eq. Guinea
GR GRC Greece|EL|Hellenic Republic
GT GTM Guatemala
GU GUM Guam @13.4,144.8
GW GNB Guinea-Bissau
GY GUY Guyana
HK HKG Hong Kong|Hong Kong SAR|Hong Kong SAR, China|Hong Kong, China @22.3,114.2
HN HND Honduras
HR HRV Croatia
HT HTI Haiti
HU HUN Hungary
ID IDN Indonesia
IE IRL Ireland|Republic of Ireland
IL ISR Israel
IM IMN Isle of Man @54.2,-4.5
IN IND India
IQ IRQ Iraq
IR IRN Iran|Islamic Republic of Iran|Iran, Islamic Rep.
IS ISL Iceland
IT ITA Italy
JE JEY Jersey @49.2,-2.1
JM JAM Jamaica
JO JOR Jordan
JP JPN Japan
KE KEN Kenya
KG KGZ Kyrgyzstan|Kyrgyz Republic
KH KHM Cambodia
KI KIR Kiribati @1.4,173
KM COM Comoros @-11.9,43.9
KN KNA Saint Kitts and Nevis @17.3,-62.7
KP PRK North Korea|Democratic People's Republic of Korea|DPRK
KR KOR South Korea|Republic of Korea
KW KWT Kuwait
KY CYM Cayman Islands @19.3,-81.3
KZ KAZ Kazakhstan
LA LAO Laos|Lao People's Democratic Republic|Lao PDR
LB LBN Lebanon
LC LCA Saint Lucia @13.9,-61
LI LIE Liechtenstein @47.2,9.5
LK LKA Sri Lanka
LR LBR Liberia
LS LSO Lesotho
LT LTU Lithuania
LU LUX Luxembourg
LV LVA Latvia
LY LBY Libya
MA MAR Morocco
MC MCO Monaco @43.7,7.4
MD MDA Moldova|Republic of Moldova
ME MNE Montenegro
MF MAF Saint Martin|Saint Martin (French part) @18.1,-63.1
MG MDG Madagascar
MH MHL Marshall Islands @7.1,171.2
MK MKD North Macedonia|Macedonia|Former Yugoslav Republic of Macedonia
ML MLI Mali
MM MMR Myanmar|Burma|Myanmar (Burma)
MN MNG Mongolia
MO MAC Macao|Macau|Macao SAR|Macau SAR|Macao SAR, China @22.2,113.5
MP MNP Northern Mariana Islands @15.2,145.7
MQ MTQ Martinique @14.6,-61
MR MRT Mauritania
MS MSR Montserrat @16.7,-62.2
MT MLT Malta @35.9,14.4
MU MUS Mauritius @-20.3,57.6
MV MDV Maldives @3.2,73.2
MW MWI Malawi
MX MEX Mexico
MY MYS Malaysia
MZ MOZ Mozambique
NA NAM Namibia
NC NCL New Caledonia
NE NER Niger
NF NFK Norfolk Island @-29,168
NG NGA Nigeria
NI NIC Nicaragua
NL NLD Netherlands|Holland
NO NOR Norway
NP NPL Nepal
NR NRU Nauru @-0.5,166.9
NU NIU Niue @-19.1,-169.9
NZ NZL New Zealand
OM OMN Oman
PA PAN Panama
PE PER Peru
PF PYF French Polynesia @-17.7,-149.4
PG PNG Papua New Guinea
PH PHL Philippines
PK PAK Pakistan
PL POL Poland
PM SPM Saint Pierre and Miquelon @46.9,-56.3
PR PRI Puerto Rico
PS PSE Palestine|State of Palestine|Palestinian Territories|West Bank and Gaza
PT PRT Portugal
PW PLW Palau @7.5,134.6
PY PRY Paraguay
QA QAT Qatar
RE REU Réunion @-21.1,55.5
RO ROU Romania
RS SRB Serbia
RU RUS Russia|Russian Federation
RW RWA Rwanda
SA SAU Saudi Arabia
SB SLB Solomon Islands
SC SYC Seychelles @-4.7,55.5
SD SDN Sudan
SE SWE Sweden
SG SGP Singapore @1.4,103.8
SH SHN Saint Helena|Saint Helena, Ascension and Tristan da Cunha @-15.9,-5.7
SI SVN Slovenia
SJ SJM Svalbard and Jan Mayen|Svalbard @78.2,16
SK SVK Slovakia|Slovak Republic
SL SLE Sierra Leone
SM SMR San Marino @43.9,12.5
SN SEN Senegal
SO SOM Somalia
SR SUR Suriname
SS SSD South Sudan|S. Sudan
ST STP São Tomé and Príncipe|São Tomé @0.3,6.7
SV SLV El Salvador
SX SXM Sint Maarten|Sint Maarten (Dutch part) @18,-63.1
SY SYR Syria|Syrian Arab Republic
SZ SWZ Eswatini|Swaziland
TC TCA Turks and Caicos Islands @21.8,-71.7
TD TCD Chad
TF ATF French Southern Territories|Fr. S. Antarctic Lands
TG TGO Togo
TH THA Thailand
TJ TJK Tajikistan
TK TKL Tokelau @-9.2,-171.8
TL TLS Timor-Leste|East Timor
TM TKM Turkmenistan
TN TUN Tunisia
TO TON Tonga @-21.2,-175.2
TR TUR Türkiye|Turkey
TT TTO Trinidad and Tobago
TV TUV Tuvalu @-8.5,179.2
TW TWN Taiwan|Taiwan, Province of China
TZ TZA Tanzania|United Republic of Tanzania
UA UKR Ukraine
UG UGA Uganda
US USA United States|United States of America|U.S.|U.S.A.
UY URY Uruguay
UZ UZB Uzbekistan
VA VAT Vatican City|Vatican|Holy See|Holy See (Vatican City State) @41.9,12.4
VC VCT Saint Vincent and the Grenadines|Saint Vincent @13.2,-61.2
VE VEN Venezuela|Bolivarian Republic of Venezuela|Venezuela, RB
VG VGB British Virgin Islands|Virgin Islands (British) @18.4,-64.6
VI VIR U.S. Virgin Islands|Virgin Islands (U.S.)|United States Virgin Islands @18,-64.8
VN VNM Vietnam|Viet Nam
VU VUT Vanuatu
WF WLF Wallis and Futuna @-13.3,-176.2
WS WSM Samoa @-13.8,-172.1
XK XKX Kosovo
YE YEM Yemen|Republic of Yemen
YT MYT Mayotte @-12.8,45.2
ZA ZAF South Africa
ZM ZMB Zambia
ZW ZWE Zimbabwe
-- --- Northern Cyprus|N. Cyprus
-- --- Somaliland
`;

/** A country or territory the map knows. */
export interface Country {
  /** Its English name, one no other has. */
  name: string;
  /** Its ISO 3166-1 codes, where it has them. */
  codes: readonly string[];
  /** Where it stands, for one too small for the world's outlines: degrees north and east. */
  at?: { latitude: number; longitude: number };
}

/** Words written more than one way, as one of them. */
const SAME: Readonly<Record<string, string>> = {
  saint: "st",
  republic: "rep",
  democratic: "dem",
  island: "is",
  islands: "is",
};

/** Words that tell no two countries apart. */
const PASSED = new Set(["the", "of", "and"]);

/**
 * A name as it is looked up: its words without marks, case, or order, so
 * "Korea, Rep.", "Republic of Korea", and "KOREA (REPUBLIC OF)" are one.
 */
function keyOf(text: string): string {
  return text
    .normalize("NFD")
    .replace(/[\p{M}.'’]/gu, "")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word !== "" && !PASSED.has(word))
    .map((word) => SAME[word] ?? word)
    .sort()
    .join(" ");
}

interface Known {
  all: readonly Country[];
  byCode: ReadonlyMap<string, Country>;
  byName: ReadonlyMap<string, Country>;
}

let known: Known | undefined;

/** The table above, read once. */
function read(): Known {
  if (known !== undefined) return known;
  const all: Country[] = [];
  const byCode = new Map<string, Country>();
  const byName = new Map<string, Country>();
  for (const line of COUNTRIES.trim().split("\n")) {
    const match = /^(\S+) (\S+) ([^@]+?)(?: @(\S+),(\S+))?$/.exec(line);
    if (match === null) continue;
    const [, two = "", three = "", list = "", north, east] = match;
    const names = list.split("|");
    const codes = two === "--" ? [] : [two, three];
    const country: Country = {
      name: names[0] ?? "",
      codes,
      ...(north === undefined || east === undefined
        ? {}
        : { at: { latitude: Number(north), longitude: Number(east) } }),
    };
    all.push(country);
    for (const code of codes) byCode.set(code, country);
    for (const name of names) byName.set(keyOf(name), country);
  }
  known = { all, byCode, byName };
  return known;
}

/** Every country and territory the map knows, by their codes. */
export const allCountries = (): readonly Country[] => read().all;

/**
 * The country a text names, by its ISO 3166-1 code of two or three letters
 * or one of its English names, whatever its case, its accents, or the order
 * of its words; undefined for a text that names none or more than one.
 */
export function countryOf(text: string): Country | undefined {
  const { byCode, byName } = read();
  return byCode.get(text.trim().toUpperCase()) ?? byName.get(keyOf(text));
}
