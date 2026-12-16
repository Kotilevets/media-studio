"""Russian speech text only. Never apply this to written subtitles."""
import datetime
import re

ABBREVIATIONS = {
    "API": "эй пи ай", "DLP": "ди эл пи", "Docker": "докер", "UI": "интерфейс",
    "JSON": "джейсон", "CSV": "си эс ви", "UTF-8": "ю ти эф восемь", "URL": "ю ар эл",
    "PDF": "пи ди эф", "HTML": "эйч ти эм эл", "SQL": "эс кью эл", "Python": "пайтон",
    "README": "ридми", "MCP": "эм си пи", "GPU": "джи пи ю", "CPU": "си пи ю",
    "Qwen": "квен", "F5": "эф пять", "MultiAutoResearcher": "мультиавторисёрчер",
    "ВКР": "вэ ка эр", "ИИ": "и и", "РФ": "эр эф", "США": "эс ша а",
}
MONTHS = "января февраля марта апреля мая июня июля августа сентября октября ноября декабря".split()
VOWEL = "аеёиоуыэюя"
RUS = r"[А-Яа-яЁё]"
STRESSED = rf"(?<![А-Яа-яЁё+]){RUS}*\+[{VOWEL}АЕЁИОУЫЭЮЯ]{RUS}*(?![А-Яа-яЁё+])"
HOMOGRAPHS = set("замок замка замки полки атлас мука мукой воды горы белки кружки уже стоит стоил плачу дорога".split())


def substitute(text, substitutions):
    for key in sorted(substitutions, key=len, reverse=True):
        if not key:
            raise ValueError("An empty pronunciation key is invalid")
        text = re.sub(r"(?<!\w)" + re.escape(key) + r"(?!\w)", lambda _: substitutions[key], text)
    return text


def numbers(text):
    if not re.search(r"\d", text):
        return text
    from num2words import num2words

    def say(n, **kwargs):
        return num2words(n, lang="ru", **kwargs)

    def date(match):
        d, m, y = map(int, match.groups())
        datetime.date(y, m, d)
        return f"{say(d, to='ordinal', case='g')} {MONTHS[m-1]} {say(y, to='ordinal', case='g')} года"

    text = re.sub(r"(?<!\d)(\d{1,2})\.(\d{1,2})\.(\d{4})(?!\d)", date, text)
    text = re.sub(r"(?<=\d)[\u00a0\u202f ](?=\d{3}\b)", "", text)
    text = re.sub(r"(?<!\w)№\s*(?=\d)", "номер ", text)
    if re.search(r"\d\s*[-–—:/]\s*\d|\d+[,.]\d+[,.]\d+|\d[-а-яА-Яa-zA-Z]|\d+:\d+", text):
        raise ValueError("Write ranges, times, units or version numbers out in the slide's spoken field")

    def number(match):
        raw, percent = match.groups()
        after = text[match.end():].lstrip()
        before = text[:match.start()].casefold()
        kw = {}
        if re.search(r"\b(?:из|от|до|около|свыше|менее|более|после|без)\s+$", before):
            kw["case"] = "g"
        if not percent and re.match(r"(?:работ|публикаци|минут|секунд|стать[ияею]|статей|строк|вершин|групп|попытк|запис|недел)", after, re.I):
            kw["gender"] = "f"
        if "," in raw or "." in raw:
            spoken = say(raw.replace(",", "."))
            return spoken + (" процента" if percent else "")
        n = int(raw)
        spoken = say(n, **kw)
        if percent:
            ending = ("ов" if 11 <= n % 100 <= 14 else {1:"", 2:"а", 3:"а", 4:"а"}.get(n % 10, "ов"))
            if "case" in kw:
                ending = "а" if ending == "" else "ов"
            spoken += " процент" + ending
        return spoken

    return re.sub(r"(?<!\w)(\d+(?:[.,]\d+)?)(\s*%)?", number, text)


def plain(text, overrides=None):
    text = substitute(" ".join(text.split()), overrides or {})
    text = substitute(text, ABBREVIATIONS)
    text = re.sub(r"(?<!\w)[−-](?=\d)", "минус ", text)
    text = numbers(text)
    if re.search(r"[\d%№]|(?<!\w)[A-ZА-ЯЁ]{2,}(?!\w)", text):
        raise ValueError("Supply the spoken reading of unexpanded numbers and acronyms")
    if "+" in re.sub(STRESSED, "", text):
        raise ValueError("Place one + immediately before the stressed Russian vowel")
    if not re.search(r"\w", text):
        raise ValueError("Empty slide")
    return text


def spoken_text(text, engine, accent, *, overrides=None, rephrased=None, evaluation=False):
    """Manual marks take precedence. Keep the held-out wording identical for both models."""
    value = plain(text, overrides)
    if engine == "qwen" and not evaluation:
        risky = {w for w in re.findall(RUS + "+", value.casefold().replace("+", "")) if w in HOMOGRAPHS}
        if risky or "+" in value:
            if not rephrased or rephrased.strip().replace("+", "") == value.replace("+", ""):
                raise ValueError("Provide a distinct qwen rephrasing for a homograph or manually stressed line")
            value = plain(rephrased, overrides)
            if "+" in value or risky.intersection(re.findall(RUS+"+", value.casefold())):
                raise ValueError("Resolve the ambiguous word rather than removing its stress mark")
    if engine == "qwen":
        value = value.replace("+", "")
        rendered = accent.process_yo(value)
    elif engine == "f5":
        rendered = accent.process_all(value, skip_regex=STRESSED)
    else:
        raise ValueError("Unknown speech engine")
    def canonical(line):
        return re.findall(r"\w+", line.casefold().replace("+", "").replace("ё", "е"))
    if canonical(rendered) != canonical(value):
        raise ValueError("Pronunciation processing changed the words. Review text.")
    if engine == "f5":
        # Verify the exact position as well as the word (a phrase may use both readings).
        pattern = r"[\w+]+"
        for before, after in zip(re.findall(pattern, value), re.findall(pattern, rendered)):
            if "+" in before and before.casefold() != after.casefold():
                raise ValueError(f"Manual stress lost: {before}")
    return rendered.strip()


def chunks(text, limit=220):
    if not 200 <= limit <= 250:
        raise ValueError("Use a chunk limit between 200 and 250")
    parts = []
    for sentence in re.split(r"(?<=[.!?…])\s+", " ".join(text.split())):
        while len(sentence) > limit:
            cuts = [m.start() for m in re.finditer(r"\s+", sentence[:limit+1])]
            if not cuts:
                raise ValueError("Word exceeds chunk limit")
            pos = max((i for i in cuts if i >= limit//2 and sentence[i-1] in ",;:—"), default=cuts[-1])
            parts.append(sentence[:pos])
            sentence = sentence[pos:].lstrip()
        if sentence:
            parts.append(sentence)
    if not parts:
        raise ValueError("No speech chunks")
    return parts
