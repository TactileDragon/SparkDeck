// Turns pasted study notes into flashcards. Everything happens in the browser:
// nothing is sent anywhere, and the same notes always give the same cards.
//
//   new NotesReader().read(text)
//     cards:    [{ front, back }]
//     unused:   [{ line, text, reason }]  lines that made no card, and why
//     headings: [{ line, text }]          titles and page numbers, not a problem
//
// Every line that isn't blank or a divider ends up in a card, in `unused`, or in
// `headings`, so nothing is ever dropped without a word.
//
// How it works: lines are cleaned up and given a level (toEntries), then
// makeCards() walks them in order. Each step either uses up some entries or
// passes, from the most certain layouts (tables, Q and A) to the least certain
// (plain sentences).

class NotesReader {
    read(text) {
        this.source = ` ${String(text || '').toLowerCase().replace(/\s+/g, ' ')} `;
        this.original = String(text || '');
        this.cards = [];
        this.waiting = new Map(); // numbered questions still without an answer
        this.section = null;      // the heading we are under
        this.heading = '';        // the latest heading of any kind
        this.lastTerm = null;     // what the latest card was about
        this.entries = this.toEntries(String(text || ''));

        this.makeCards();

        const seen = new Set();
        const cards = this.cards.filter(card => {
            const key = `${card.front}\n${card.back}`.toLowerCase();
            if (!card.back || seen.has(key)) return false;
            seen.add(key);
            return true;
        }).map(({ front, back }) => ({ front, back }));

        const unused = [];
        const headings = [];
        for (const entry of this.entries) {
            if (entry.state === 'heading') {
                headings.push({ line: entry.line, text: entry.text.replace(/\s*[\t|]\s*/g, ' ').trim() });
            } else if (entry.state !== 'used') {
                unused.push({ line: entry.line, text: entry.text, reason: entry.reason || REASONS.sentence });
            }
            for (const left of entry.left) unused.push({ line: entry.line, ...left });
        }
        return { cards, unused, headings };
    }

    // ----- Reading the lines -----

    toEntries(text) {
        const lines = text.replace(/\r\n?/g, '\n').split('\n');
        let entries = [];
        let blank = false;
        let blanks = 0;

        lines.forEach((raw, index) => {
            // Word and slides use a vertical tab or U+2028 for a new line inside one item
            for (const part of raw.split(/[\v\f\u2028\u2029]/)) {
                const line = part.replace(/[\u200b-\u200d\u2060\ufeff\u00ad]/g, '').replace(/[\u00a0\u2000-\u200a\u202f]/g, ' ');
                if (!line.trim()) {
                    blank = true;
                    continue;
                }
                if (/^[\s\-_=*~#.•·–—|:+]+$/.test(line)) { // a divider, or the rule under a table's titles
                    if (line.includes('|') && entries.length) entries[entries.length - 1].tableHead = true;
                    else blank = true;
                    continue;
                }
                const asked = entries.length && /\?["”’)]?$/.test(entries[entries.length - 1].text) && /^\s*\d+\s*$/.test(line);
                if (!asked && /^\s*(?:(?:slide|page|p\.?|pg\.?)\s*)?\d+(?:\s*(?:of|\/)\s*\d+)?\s*$/i.test(line)) {
                    // Page and slide numbers come along when slides or a PDF are pasted
                    entries.push({ line: index + 1, text: line.trim(), state: 'heading', level: 0, indent: 0, kind: null, hash: 0, left: [], number: null });
                    blank = true;
                    continue;
                }
                const entry = this.toEntry(line, index + 1);
                entry.blankBefore = blank && entries.length > 0;
                if (entry.blankBefore) blanks++;
                blank = false;
                entries.push(entry);
            }
        });

        // Google Docs and some web pages put a blank line after every line. There,
        // a blank says nothing about what belongs together.
        if (entries.length > 5 && blanks >= (entries.length - 1) * 0.7) {
            entries.forEach(entry => { entry.blankBefore = false; });
        }

        this.findLetters(entries);
        entries = this.joinWrapped(entries);
        this.setLevels(entries);
        return entries;
    }

    toEntry(line, number) {
        const indent = line.match(/^\s*/)[0].replace(/\t/g, '    ').length;
        const entry = { line: number, indent, kind: null, number: null, hash: 0, state: null, reason: '', left: [], topic: null };
        let text = line.trim();

        const hash = text.match(/^(#{1,6})\s+(.+?)\s*#*$/);
        if (hash) {
            entry.hash = hash[1].length;
            text = hash[2];
        }

        text = text.replace(/^(?:>\s*)+/, '');
        const section = text.match(/^\d{1,2}(?:\.\d{1,2})+\.?\s+([A-Z].{2,60})$/); // "1.2 Separation of powers"
        if (section && this.isTitle(section[1]) && wordCount(section[1]) <= 6) {
            entry.hash = 2;
            entry.text = this.cleanText(section[1]);
            return entry;
        }
        const bullet = text.match(/^([-–—*+•●○◦◘▪▫■□◆◇❖‣⁃∙·➢➤►▶→✓✔✗☐☑\uf000-\uf0ff])\s+(?:\[[ xX]?\]\s*)?(.+)$/)
            || text.match(/^([•●○◦▪▫■□◆❖‣➢➤►✓✔\uf000-\uf0ff])()(.+)$/)
            || text.match(/^(o)(?:\t| {2,})(.+)$/); // Word's round bullet comes through as the letter o
        const numbered = text.match(/^\(?(\d{1,3}(?:\.\d{1,2})*)(?:[.)]|\.\))(?:\s+|(?=[A-Za-z]))(.+)$/);
        const roman = text.match(/^\(?([ivx]{2,5}|[IVX]{2,5})[.)]\s+(.+)$/);
        if (bullet) {
            entry.kind = `bullet ${bullet[1]}`;
            text = bullet[bullet.length - 1];
        } else if (numbered) {
            entry.kind = `number ${numbered[1].split('.').length}`;
            entry.number = numbered[1];
            text = numbered[2];
        } else if (roman) {
            entry.kind = 'roman';
            text = roman[2];
        }

        entry.text = this.cleanText(text);
        return entry;
    }

    cleanText(text) {
        return text
            .replace(/!?\[([^\]]+)\]\((?:[^)\s]+)\)/g, '$1')            // Markdown links
            .replace(/(\*\*|__|==|~~)(?=[^\s_*=~])(.+?)\1/g, '$2')              // bold, highlight
            .replace(/(^|[\s(])[*_](?=\S)([^*_]+?)[*_](?=[\s).,:;!?]|$)/g, '$1$2') // italics
            .replace(/`([^`]+)`/g, '$1')
            .replace(/^\*\*\s*|\s*\*\*$/g, '')
            .trim();
    }

    // "a." and "B)" are list letters only when the letter before or after them
    // in the notes is their neighbour in the alphabet. Otherwise "A. Lincoln"
    // and "A. Paris" would lose their A.
    findLetters(entries) {
        const lettered = entries.filter(entry => !entry.state && !entry.kind && /^\(?[A-Za-z][.)]\s+\S/.test(entry.text));
        const letterOf = entry => entry.text.replace('(', '').charCodeAt(0);
        const romans = entries.some(entry => entry.kind === 'roman');
        const isList = lettered.map((entry, i) => [-1, 1].some(step => lettered[i + step] && letterOf(lettered[i + step]) === letterOf(entry) + step)
            || /^\(?[a-z]\)/.test(entry.text));
        lettered.forEach((entry, i) => {
            const letter = String.fromCharCode(letterOf(entry));
            const isRoman = romans && /[IVX]/i.test(letter) && !isList[i];
            if (!isList[i] && !isRoman) return;
            entry.kind = isRoman ? 'roman' : letter === letter.toLowerCase() ? 'letter' : 'Letter';
            entry.number = letter.toLowerCase();
            entry.text = entry.text.replace(/^\(?[A-Za-z][.)]\s+/, '');
        });
    }

    // Text copied from a PDF or an e-mail is cut in the middle of sentences
    joinWrapped(entries) {
        const joined = [];
        for (const entry of entries) {
            const before = joined[joined.length - 1];
            if (before && !before.state && !entry.state && !entry.kind && !entry.hash && !entry.blankBefore && !before.hash && !entry.text.includes('\t') && !before.text.includes('\t')) {
                const open = !/[.?!:;]["”’)]?$/.test(before.text);
                const cut = /[a-z]-$/.test(before.text) && /^[a-z]/.test(entry.text);
                const lower = /^[a-z(]/.test(entry.text) && before.text.length >= 40 && !this.splitPair(entry.text);
                const hanging = before.text.length >= 40 && /(?:,|\b(?:the|a|an|of|and|or|in|by|to|with|for|from|is|are|was|were|that|which|as|at|on))$/i.test(before.text);
                if (cut || (open && (lower || hanging))) {
                    before.text = cut ? before.text.slice(0, -1) + entry.text : `${before.text} ${entry.text}`;
                    continue;
                }
            }
            joined.push(entry);
        }
        return joined;
    }

    // Level 0 is a plain line, 1 a list item, 2 an item inside an item, and so on.
    // Pasting often loses the indent, so a new kind of bullet also counts as deeper.
    setLevels(entries) {
        const least = entries.reduce((min, entry) => (entry.state ? min : Math.min(min, entry.indent)), Infinity);
        let stack = [];
        entries.forEach(entry => {
            if (entry.state) {
                stack = [];
                return;
            }
            const indent = entry.indent - least;
            const paragraph = entry.blankBefore && entry.text.length > 60;
            const kind = entry.kind || (indent >= 2 && !paragraph ? 'indent' : null);
            if (!kind || entry.hash) {
                stack = [];
                entry.level = 0;
                return;
            }
            const same = stack.findIndex(item => item.kind === kind && Math.abs(item.indent - indent) < 2);
            if (same >= 0) {
                stack = stack.slice(0, same + 1);
            } else {
                while (stack.length && stack[stack.length - 1].indent > indent + 1) stack.pop();
                stack.push({ kind, indent });
            }
            entry.level = stack.length;
        });
    }

    // How many entries after `index` sit inside it
    kidsOf(index) {
        const entry = this.entries[index];
        const kids = [];
        for (let i = index + 1; i < this.entries.length; i++) {
            const kid = this.entries[i];
            if (kid.level <= entry.level || kid.hash) break;
            if (!kids.length && entry.level === 0 && Number(kid.number) > 1) break; // that list started above this line
            if (kid.state) break;
            kids.push(kid);
        }
        return kids;
    }

    directKids(kids) {
        const top = Math.min(...kids.map(kid => kid.level));
        return kids.filter(kid => kid.level === top);
    }

    // ----- Making the cards -----

    makeCards() {
        for (let i = 0; i < this.entries.length; i++) {
            const entry = this.entries[i];
            if (entry.state || entry.done) continue;
            this.readTable(i)
                || this.readFurniture(i)
                || this.readAnswerKey(i)
                || this.readLabels(i)
                || this.readQuestion(i)
                || this.readParent(i)
                || this.readTitle(i)
                || this.readPair(entry)
                || this.readSentences(entry)
                || this.leave(entry);
        }
    }

    addCard(front, back, used = [], term = null) {
        const card = { front: this.tidy(front), back: this.tidyBack(back) };
        // A translation or a formula stays exactly as written
        if (typeof back === 'string' && /^What does .+ (?:mean|equal)\?$/.test(front)) card.back = back.trim();
        this.cards.push(card);
        used.forEach(entry => { entry.state = 'used'; });
        this.lastTerm = term;
        this.lastCard = card;
        return true;
    }

    leave(entry) {
        entry.done = true;
        if (!entry.reason) {
            entry.reason = wordCount(entry.text) <= 3 && !/[.!]$/.test(entry.text) ? REASONS.alone : REASONS.sentence;
        }
        return true;
    }

    asHeading(entry) {
        entry.state = 'heading';
        this.heading = entry.text;
        return true;
    }

    // Rows from a table or a spreadsheet, or a Quizlet export: cells split by tabs or bars
    cellsOf(entry) {
        if (entry.hash) return null;
        const text = entry.text;
        let cells = null;
        if (/\t/.test(text)) cells = text.split(/\t+/);
        else if (/^\|.*\|$/.test(text) || /\s\|\s/.test(text)) cells = text.replace(/^\||\|$/g, '').split('|');
        else if (/\S {3,}\S/.test(text)) cells = text.split(/ {3,}/);
        if (!cells) return null;
        cells = cells.map(cell => cell.trim()).filter(Boolean);
        return cells.length > 1 ? cells : null;
    }

    readTable(i) {
        let cells = this.cellsOf(this.entries[i]);
        if (!cells) return false;
        const spaced = !/[\t|]/.test(this.entries[i].text);
        const next = this.entries[i + 1] && this.cellsOf(this.entries[i + 1]);
        if (spaced && !next && !this.tableTitles) return false; // One wide gap could be a slip

        const known = cells.filter(cell => TABLE_TITLES.test(cell)).length;
        const isTitles = this.entries[i].tableHead || (known === cells.length) || (known >= 1 && cells.length > 2 && TABLE_TITLES.test(cells[0]));
        if (isTitles && next) {
            this.tableTitles = cells;
            this.asHeading(this.entries[i]);
            i++;
        } else {
            this.tableTitles = null;
        }
        for (; i < this.entries.length; i++) {
            const entry = this.entries[i];
            cells = this.cellsOf(entry);
            if (!cells) break;
            const [term, ...rest] = cells;
            const titles = this.tableTitles;
            if (titles && rest.length > 1 && titles.length === cells.length && titles.slice(1).every(title => GENERIC.test(title))) {
                rest.forEach((cell, n) => this.addCard(this.genericFront(titles[n + 1], term), cell, [entry], term));
                continue;
            }
            const back = rest.length === 1 ? rest[0]
                : rest.map((cell, n) => (titles && titles[n + 1] ? `${titles[n + 1]}: ${cell}` : cell)).join('; ');
            this.addCard(rest.length === 1 ? this.frontFor(term, back) : this.plainFront(term), back, [entry], term);
        }
        this.tableTitles = null;
        return true;
    }

    // Lines around the notes rather than in them: whose they are, reminders, links
    readFurniture(i) {
        const entry = this.entries[i];
        if (i < 6 && entry.level === 0 && /^(?:name|date|class|course|period|section|topic|subject|teacher|professor|prof|instructor|lecturer)\s*:/i.test(entry.text)) {
            return this.asHeading(entry);
        }
        if (REMINDER.test(entry.text) && !this.isQuestion(entry) && splitSentences(entry.text).length < 2) {
            entry.reason = REASONS.reminder;
            return this.leave(entry);
        }
        if (/(?:https?:\/\/|www\.)\S+$/i.test(entry.text) && wordCount(entry.text) < 5) {
            entry.reason = REASONS.link;
            return this.leave(entry);
        }
        return false;
    }

    // "Answers" or "Answer key", then numbered answers to the questions above it
    readAnswerKey(i) {
        if (!ANSWER_KEY.test(this.entries[i].text) || !this.waiting.size) return false;
        let found = false;
        for (let k = i + 1; k < this.entries.length; k++) {
            const entry = this.entries[k];
            const open = entry.number && this.waiting.get(entry.number);
            if (!open) break;
            const option = open.options && open.options.find(item => item.number === (entry.text.match(/^\(?([a-h])\)?[.)]?(?:\s|$)/i) || [])[1]?.toLowerCase());
            open.card.back = this.tidyBack(option ? option.text : entry.text);
            [open.entry, entry, ...(open.options || [])].forEach(item => { item.state = 'used'; });
            this.waiting.delete(entry.number);
            found = true;
        }
        return found && this.asHeading(this.entries[i]);
    }

    // "Term:" then "Definition:", or "Front:" then "Back:", each on its own line
    readLabels(i) {
        const entry = this.entries[i];
        const next = this.entries[i + 1];
        const first = entry.text.match(/^(?:term|word|front|concept|vocabulary|key term)\s*\d*\s*[:\-–]\s*(.+)$/i);
        const second = next && next.text.match(/^(?:definition|meaning|back|def|explanation)\s*\d*\s*[:\-–]\s*(.+)$/i);
        if (first && second) {
            return this.addCard(this.frontFor(first[1], second[1]), second[1], [entry, next], first[1]);
        }
        if (second && !/[:?.]$/.test(entry.text) && wordCount(entry.text) <= 6 && !this.splitPair(entry.text)) {
            return this.addCard(this.frontFor(entry.text, second[1]), second[1], [entry, next], entry.text);
        }
        const defined = entry.text.match(/^definition\s*(?::|of|-)\s*(.+)$/i);
        if (defined && next && !/:\s/.test(defined[1]) && wordCount(defined[1]) <= 6 && !this.isQuestion(next)) {
            return this.addCard(this.frontFor(defined[1], next.text), next.text, [entry, next], defined[1]);
        }
        return false;
    }

    // ----- Questions -----

    splitQuestion(text) {
        const filled = text.includes('___') && text.match(/\(([^()]+)\)[.\s]*$/); // "The ____ makes ATP. (mitochondria)"
        if (filled && filled.index > 0) return { front: text.slice(0, filled.index), answer: filled[1] };
        const label = text.match(/^(?:q|question)\s*#?\d*\s*[:.)\-–]\s*(.+)$/i) || text.match(/^question\s+\d+\s+(.+)$/i);
        const body = label ? label[1].replace(/^\d+[.)]\s*/, '') : text;
        const split = body.match(/^(.*?\?["”’)\]]*)(?:\s+(.+))?$/);
        if (split && /[a-z]{2}|\d/i.test(split[1])) {
            const rest = (split[2] || '').replace(ANSWER_LABEL, '').replace(/^[-–—:=]\s*/, '');
            if (/\?["”’)\]]*$/.test(rest)) return { front: body, answer: '' }; // two questions in a row
            return { front: split[1], answer: rest };
        }
        if (label) {
            const inline = body.match(/^(.+?)[\s.;]+(?:a|ans|answer)\s*:\s*(.+)$/i);
            return inline ? { front: this.asQuestion(inline[1]) || inline[1], answer: inline[2] } : { front: this.asQuestion(body) || body, answer: '' };
        }
        return null;
    }

    isQuestion(entry) {
        return Boolean(entry && this.splitQuestion(entry.text));
    }

    readQuestion(i) {
        const entry = this.entries[i];
        const next = this.entries[i + 1];
        let question = this.splitQuestion(entry.text);
        if (!question) {
            // "Define osmosis" or "Fill in the ____", when an answer follows it
            const asked = this.asQuestion(entry.text) || (/___/.test(entry.text) && entry.text);
            if (!asked || this.kidsOf(i).length || (this.splitPair(entry.text) || {}).def) return false;
            const answered = next && !this.isQuestion(next) && !(next.kind && next.kind === entry.kind) && !next.state
                && (ANSWER_LABEL.test(next.text) || /___/.test(entry.text) || Boolean(entry.number) || (COMMAND.test(entry.text) && !next.blankBefore));
            if (!answered && !entry.number) return false;
            question = { front: asked, answer: '' };
        }

        if (question.answer) {
            const kids = this.kidsOf(i).filter(kid => !this.standsAlone(kid));
            this.addCard(question.front, [question.answer, ...kids.map(kid => kid.text)], [entry, ...kids]);
            return true;
        }

        const { answer, used, options } = this.findAnswer(i);
        if (answer) return this.addCard(question.front, answer, [entry, ...used]);

        entry.reason = REASONS.noAnswer;
        entry.done = true;
        if (entry.number) { // The answer may come in an answer key at the end
            const card = { front: this.tidy(question.front), back: '' };
            this.cards.push(card);
            this.waiting.set(entry.number, { card, entry, options });
            if (options) options.forEach(option => { option.done = true; option.reason = REASONS.options; });
        }
        return true;
    }

    // Everything after a question that belongs to its answer
    findAnswer(i) {
        const entries = this.entries;
        const question = entries[i];
        const used = [];
        const items = [];

        // Multiple choice: lettered options, with the right one named after them
        let k = i + 1;
        const options = [];
        while (entries[k] && /^letter$/i.test(entries[k].kind)) options.push(entries[k++]);
        if (options.length > 1) {
            const key = entries[k] && entries[k].text.match(/^(?:the\s+)?(?:correct\s+)?(?:a|ans|answer)(?:\s+is)?\s*[:.)\-–]?\s*\(?([a-h])\)?(?:[.):]|\s|$)\s*(.*)$/i);
            const marked = options.find(option => /(?:\*|✓|✔|\(correct\))\s*$/i.test(option.text));
            const right = marked || (key && options.find(option => option.number === key[1].toLowerCase()));
            if (right) {
                const answer = right.text.replace(/\s*(?:\*|✓|✔|\(correct\))\s*$/i, '');
                return { answer, used: key ? [...options, entries[k]] : options, options };
            }
            const singular = /^(?:which|what|who)\b/i.test(question.text) && !/^\S+\s+(?:are|were)\b/i.test(question.text);
            if (singular) return { answer: null, used: [], options };
        }

        for (k = i + 1; k < entries.length; k++) {
            const entry = entries[k];
            const isKid = entry.level > question.level && question.level > 0 || (entry.level > 0 && question.level === 0);
            const labelled = ANSWER_LABEL.test(entry.text);
            if (entry.state || entry.hash || this.isQuestion(entry) || ANSWER_KEY.test(entry.text)) break;
            if (question.number && entry.kind === question.kind) break; // the next number is the next question
            if (items.length === 0) {
                if (REMINDER.test(entry.text) || (entry.blankBefore && !labelled && (this.splitPair(entry.text) || this.isTitle(entry.text) && this.kidsOf(k).length))) break;
            } else if (!isKid || entry.level === question.level) {
                const named = (this.splitPair(entry.text) || {}).term;
                const asked = named && question.text.toLowerCase().includes(named.toLowerCase());
                if (entry.blankBefore || labelled || (this.standsAlone(entry) && !asked) || this.kidsOf(k).length) break;
                const sentence = /[.!]$/.test(entry.text);
                const startsList = !/[.!]$/.test(items[0].text);
                if (!asked && !(startsList && !sentence) && !PRONOUN.test(entry.text) && !sentence) break;
            } else if (entry.blankBefore && !items[items.length - 1].level) {
                break;
            } else if (items[0].level === 0 && entry.level > 0 && /[.!]$/.test(items[0].text) && this.standsAlone(entry)) {
                break;
            }
            const text = entry.text.replace(ANSWER_LABEL, '');
            used.push(entry);
            if (text) items.push({ text, level: entry.level });
            else items.length || items.push({ text: '', level: 0 });
        }
        const texts = items.map(item => item.text).filter(Boolean);
        return { answer: texts.length ? texts : null, used };
    }

    // Would this line make a card of its own?
    standsAlone(entry) {
        if (entry.state || entry.hash) return true;
        const pair = this.splitPair(entry.text);
        if (pair && pair.def && !ASIDE.test(entry.text)) return true;
        return this.isQuestion(entry) || Boolean(this.cellsOf(entry)) || Boolean(this.parseSentence(entry.text));
    }

    // Turn "Define osmosis" and "List the stages" into real questions
    asQuestion(text) {
        const body = text.replace(/[:.\s]+$/, '');
        let match = body.match(/^define\s+(?:the term\s+)?(.+)$/i);
        if (match) return this.whatIs(match[1]);
        match = body.match(/^(?:list|name|identify|give|state)\s+(?:and\s+\w+\s+)?(.+)$/i);
        if (match) return `What ${isPlural(match[1]) || NUMBER.test(match[1]) ? 'are' : 'is'} ${lowerArticle(match[1])}?`;
        match = body.match(/^how to\s+(.+)$/i);
        if (match) return `How do you ${match[1]}?`;
        match = body.match(/^(describe|explain|compare|outline|summarize|discuss)\s+(.+)$/i);
        if (match) return `How would you ${match[1].toLowerCase()} ${match[2]}?`;
        if (/^(?:what|who|whom|whose|when|where|why|how|which)\s+(?:is|are|was|were|do|does|did|can|could|has|have|had|will|would|should|many|much|long|often|far|old|kind|type)\b/i.test(body)) return `${body}?`;
        return null;
    }

    // ----- Headings and lists -----

    isTitle(text) {
        return wordCount(text) <= 9 && !/[.!?;,]$/.test(text) && /^["“(]?[A-Z0-9À-Þ]/.test(text) && !(this.splitPair(text) || {}).def;
    }

    isCourseTitle(text) {
        return /^(?:chapter|unit|lecture|lesson|week|module|section|part|day|topic|notes?|class|study guide|review|summary|introduction|overview|key terms|vocabulary|vocab|definitions?|terms|important|objectives|learning)\b/i.test(text)
            || /\b(?:notes|review|chapter \d+|lecture \d+|unit \d+|exam \d*|midterm|study guide|vocabulary|vocab|key terms)$/i.test(text.replace(/:$/, ''));
    }

    // A line with others inside it: a heading, "Stages of mitosis:", or a term with details
    readParent(i) {
        const entry = this.entries[i];
        const kids = this.kidsOf(i);
        if (!kids.length) return false;
        const direct = this.directKids(kids);
        const pair = this.splitPair(entry.text);
        const alone = direct.filter(kid => this.standsAlone(kid) || this.kidsOf(this.entries.indexOf(kid)).length);
        const loose = direct.filter(kid => !alone.includes(kid));

        if (pair && pair.def && !this.isCourseTitle(entry.text)) {
            this.readPair(entry);
            const card = this.lastCard;
            this.giveTopic(kids, pair.term);
            if (entry.state === 'used' && loose.length) {
                this.addTo(card, loose.map(kid => kid.text));
                loose.forEach(kid => { kid.state = 'used'; });
            }
            return true;
        }

        const title = calm(entry.text.replace(/\s*[:\-–—]$/, ''));
        const isSentence = !/:$/.test(entry.text) && this.parseSentence(entry.text);
        const front = !isSentence && this.listFront(title, direct, entry.topic || this.section);
        if (!front) { // An ordinary sentence with a list under it
            if (this.readSentences(entry) && entry.state === 'used' && loose.length) {
                this.addTo(this.lastCard, loose.map(kid => kid.text));
                loose.forEach(kid => { kid.state = 'used'; });
            }
            return true;
        }

        if (this.isCourseTitle(title)) {
            this.section = null;
            return this.asHeading(entry);
        }

        const topic = GENERIC.test(title) && (entry.topic || this.section) ? (entry.topic || this.section) : title;
        if (entry.level === 0) this.section = topic;
        if (!alone.length || alone.length < direct.length / 2 && !alone.some(kid => this.isQuestion(kid))) {
            // One card for the whole list
            const lines = direct.map(kid => {
                const inner = this.directText(kid);
                return inner ? `${kid.text.replace(/[:.]$/, '')} (${inner})` : kid.text;
            });
            return this.addCard(front, lines, [entry, ...kids], title);
        }

        this.giveTopic(kids, topic);
        // "Stages of mitosis" with a meaning for each stage: also ask for the stages
        const names = direct.map(kid => (this.splitPair(kid.text) || {}).term || (this.kidsOf(this.entries.indexOf(kid)).length ? kid.text.replace(/:$/, '') : null)).filter(Boolean);
        if (this.isListTitle(title) && names.length > 1 && names.length === direct.length && !names.some(name => GENERIC.test(name))) {
            this.addCard(front, names, [entry], title);
        } else if (loose.length) {
            this.addCard(`What should you know about ${this.withArticle(title)}?`, loose.map(kid => kid.text), [entry, ...loose], title);
        } else {
            this.asHeading(entry);
        }
        return true;
    }

    directText(entry) {
        const kids = this.kidsOf(this.entries.indexOf(entry));
        return kids.map(kid => kid.text.replace(/[.;]$/, '')).join(', ');
    }

    giveTopic(kids, topic) {
        kids.forEach(kid => { kid.topic = topic; });
    }

    // A title without marked lines inside it, as slides and handwritten notes have
    readTitle(i) {
        const entry = this.entries[i];
        const text = entry.text;
        const colon = /:$/.test(text);
        if (!entry.hash && !this.isTitle(text)) return false;

        const block = [];
        for (let k = i + 1; k < this.entries.length; k++) {
            const line = this.entries[k];
            if (line.hash || line.level !== entry.level || line.state || (line.blankBefore && !(entry.hash && !block.length)) || this.kidsOf(k).length) break;
            block.push(line);
        }
        const title = calm(text.replace(/\s*:$/, ''));
        const capitals = /[A-Z]{3}/.test(text) && text === text.toUpperCase() && wordCount(text) > 1;
        const isHeading = entry.hash || capitals || colon;
        const loose = block.filter(line => !this.standsAlone(line) && !REMINDER.test(line.text));
        const course = this.isCourseTitle(title);

        if (this.readPairsOfLines(entry, block)) return true;

        if (course || (!block.length && isHeading)) {
            if (course || !GENERIC.test(title)) this.section = course ? null : title;
            return this.asHeading(entry);
        }
        // "Types of bonds", then a line for each type
        const members = block.slice(0, block.findIndex(line => !(this.splitPair(line.text) || {}).def) + 1 || block.length).filter(line => (this.splitPair(line.text) || {}).def);
        if (members.length > 1 && members.length < 13 && /\sof\s/i.test(title) && this.isListTitle(title) && !course) {
            const names = members.map(line => this.splitPair(line.text).term);
            if (!names.some(name => GENERIC.test(name))) return this.addCard(this.listFront(title, [], null), names, [entry], title);
        }
        // "Three things plants need:" and its list, with other notes right after it
        const run = block.slice(0, block.findIndex(line => !loose.includes(line)));
        if (loose.length < block.length && run.length > 1 && (colon || this.isListTitle(title)) && run.every(line => !/[.!]$/.test(line.text))) {
            const front = this.listFront(title, run, entry.topic || this.section);
            if (front) return this.addCard(front, run.map(line => line.text), [entry, ...run], title);
        }
        if (block.length && loose.length === block.length) {
            const longLine = line => wordCount(line.text) >= 4 || /[.!]$/.test(line.text);
            // A term, then what it means on the next line
            if (block.length === 1 && longLine(block[0]) && wordCount(title) <= 7) {
                return this.addCard(this.frontFor(title, block[0].text), block[0].text, [entry, ...block], title);
            }
            const isList = isHeading || this.isListTitle(title) || (block.every(longLine) && wordCount(title) <= 5) || block.every(line => startsWithVerb(line.text));
            if (isList && (block.length > 1 || colon)) {
                const front = this.listFront(title, block, entry.topic || this.section);
                if (front) {
                    this.section = title;
                    return this.addCard(front, block.map(line => line.text), [entry, ...block], title);
                }
            }
        }
        // A title over lines that can each make their own card
        const startsSection = entry.level === 0 && (i === 0 || entry.blankBefore || isHeading);
        if (startsSection && i + 1 < this.entries.length && (block.length ? loose.length < block.length : this.entries[i + 1].blankBefore || this.entries[i + 1].hash || this.entries[i + 1].state)) {
            if (!GENERIC.test(title)) this.section = title;
            return this.asHeading(entry);
        }
        return false;
    }

    // Term, meaning, term, meaning: how a two-column table comes out of Google Docs
    readPairsOfLines(entry, block) {
        const lines = [entry, ...block];
        if (lines.length < 4 || lines.length % 2) return false;
        const terms = lines.filter((_, n) => n % 2 === 0);
        const meanings = lines.filter((_, n) => n % 2 === 1);
        const hasTitles = TABLE_TITLES.test(terms[0].text) && TABLE_TITLES.test(meanings[0].text);
        const isTerm = line => wordCount(line.text) <= 5 && !/[.!?:]$/.test(line.text) && !this.splitPair(line.text);
        const isMeaning = line => wordCount(line.text) >= 4 && !this.isQuestion(line);
        const from = hasTitles ? 1 : 0;
        if (!terms.every(isTerm) || !meanings.slice(from).every(isMeaning)) return false;
        if (terms.some((term, n) => n >= from && wordCount(term.text) >= wordCount(meanings[n].text))) return false;
        if (hasTitles) [terms[0], meanings[0]].forEach(line => this.asHeading(line));
        for (let n = from; n < terms.length; n++) {
            this.addCard(this.frontFor(terms[n].text, meanings[n].text), meanings[n].text, [terms[n], meanings[n]], terms[n].text);
        }
        return true;
    }

    isListTitle(title) {
        return isPlural(title) || NUMBER.test(title) || /^(?:there (?:are|is)|types?|kinds?)\b/i.test(title);
    }

    // The question for a card whose answer is a list
    listFront(title, items, topic) {
        const asked = this.asQuestion(title);
        if (asked) return asked;
        let match = title.match(/^there (?:are|were) (.+)$/i);
        if (match) return `What are the ${match[1].replace(/^(?:the|some)\s+/i, '')}?`;
        match = title.match(/^(.+?)\s+(is|are|was|were)(?:\s*(?:the following|as follows))?$/i);
        if (match) return `What ${match[2].toLowerCase()} ${lowerArticle(this.lowerIfCommon(match[1]))}?`;
        match = title.match(/^(.+?)\s+(is|are) (made (?:up )?of|composed of|divided into|used (?:for|to|in)|caused by|found in|known for|responsible for)$/i);
        if (match) return `What ${match[2].toLowerCase()} ${lowerArticle(match[1])} ${match[3].toLowerCase()}?`;
        match = title.match(/^(.{2,60}?)\s+(includes?|contains?|has|have|needs?|requires?|consists? of|causes?|produces?|uses?|provides?|involves?)(?:\s+(.+?))?(?:\s*the following)?$/i);
        if (match && !/\bof$/i.test(match[1])) {
            const verb = match[2].toLowerCase();
            const isBase = BASE_VERBS.has(verb.split(' ')[0]) || verb === 'have' || verb === 'consist of' || verb === 'include';
            const does = isBase ? 'do' : 'does';
            const base = verb === 'has' ? 'have' : isBase ? verb : verb.replace(/^(\w+?)s( of)?$/, '$1$2');
            const what = match[3] ? ` ${match[3].replace(/^(?:the|its|their)\s+/i, '')}` : '';
            if (!match[3] || NUMBER.test(match[3])) return `What${what} ${does} ${lowerArticle(this.lowerIfCommon(match[1]))} ${base}?`;
        }
        if (/[.!]$/.test(title) || wordCount(title) > 12) return null;
        if (GENERIC.test(title)) {
            if (!topic) return `What are the ${title.toLowerCase()}?`;
            return this.genericFront(title, topic);
        }
        if (items.length && items.every(item => startsWithVerb(item.text))) {
            return `What ${isPlural(title) ? 'do' : 'does'} ${this.withArticle(title)} do?`;
        }
        const details = items.filter(item => startsWithVerb(item.text) || /^(?:has|have|had|is|are|was|were|can|cannot|made|found|used|located|no|not|very)\s/i.test(item.text));
        if (this.isListTitle(title) && (!details.length || /\sof\s/i.test(title) || NUMBER.test(title))) {
            const name = lowerArticle(this.lowerIfCommon(title));
            return `What ${isPlural(title) || NUMBER.test(title) ? 'are' : 'is'} ${/^(?:the|a|an|my|our)\s/i.test(name) ? '' : 'the '}${name}?`;
        }
        return `What should you know about ${this.withArticle(title)}?`;
    }

    // "Function" under "Mitochondria" becomes "What is the function of mitochondria?"
    genericFront(label, topic) {
        const name = label.toLowerCase().replace(/\s*:$/, '');
        const about = this.withArticle(topic);
        if (/^(?:definition|meaning)$/.test(name)) return this.whatIs(topic);
        if (/^(?:who|what|when|where|why|how)$/.test(name)) return `For ${about}, ${name}?`;
        if (/^examples?$/.test(name)) return `What is an example of ${about}?`.replace('is an example', name === 'example' ? 'is an example' : 'are examples');
        if (/^authors?$/.test(name)) return `Who wrote ${about}?`;
        const link = /^(?:nursing considerations|considerations|interventions|prevention|treatment|treatments|cure|test|formula|symbol|unit|units|abbreviation)$/.test(name) ? 'for' : 'of';
        return `What ${isPlural(name) ? 'are' : 'is'} the ${name} ${link} ${about}?`;
    }

    // ----- One line: a term and what it means -----

    splitPair(text) {
        if (/\t/.test(text)) return null;
        const places = [];
        const marks = /:(?=\s|$|[A-Za-z(“"])|\s+(?:-{1,2}|–|—|=|==?>|-+>|→|⇒)\s+|—/g; // no lookbehind here: older iPhones cannot read it
        let mark;
        while ((mark = marks.exec(text)) && places.length < 4) places.push([mark.index, mark[0]]);
        const dashes = (text.match(/—/g) || []).length;
        for (const [at, sign] of places) {
            const term = text.slice(0, at).trim();
            const def = text.slice(at + sign.length).trim();
            const kind = sign.trim();
            if (!term || (!def && kind !== ':')) continue;
            if (/\?/.test(term) || /[.!;]\s/.test(term.replace(/\b(?:St|Dr|Mr|Mrs|Ms|v|vs|Mt|No|Fig|Jr|Sr|[A-Z])\.\s/g, ''))) return null;
            if (kind === ':' && /^(?:https?|ftp|mailto)$/i.test(term.split(/\s/).pop())) continue;
            if (/\d$/.test(term) && /^\d/.test(def) && kind !== '=') continue; // 1914 - 1918
            if (kind === '—' && dashes > 1 && wordCount(term) > 1) return null; // an aside inside a sentence
            if (wordCount(term) > (kind === ':' ? 12 : 8) || term.length > 100) return null;
            if (kind !== ':' && kind !== '=' && /\b(?:is|are|was|were|has|have)\b/i.test(term)) return null;
            if ((kind === '→' || kind === '->' || kind === '⇒') && places.length > 1) return null; // a chain of steps
            return { term, def, kind };
        }
        return null;
    }

    readPair(entry) {
        const pair = this.splitPair(entry.text);
        if (!pair || !pair.def) return false;
        const { term, def, kind } = pair;

        if (ASIDE.test(entry.text) && this.lastCard && !entry.blankBefore) {
            this.addTo(this.lastCard, [entry.text]);
            entry.state = 'used';
            return true;
        }
        if (REMARK.test(term)) { // "Remember: ..." is a sentence with a label on it
            const shorter = { ...entry, text: def, left: [] };
            if (this.readPair(shorter) || this.readSentences(shorter)) {
                entry.state = shorter.state;
                entry.left = shorter.left;
                entry.reason = shorter.reason;
                return true;
            }
            return false;
        }
        // "The states of matter are: solid, liquid, gas" is a sentence
        if (/\s(?:is|are|was|were|include|includes)$/i.test(term)) {
            const made = this.parseSentence(`${term} ${def}`);
            if (made) return this.addCard(made.front, made.back, [entry], made.term);
        }
        // "Michigan: Lansing" under "Capitals", "1st: ..." under "Amendments"
        const under = this.heading.toLowerCase().match(/\b(capital|symbol|formula|nickname|abbreviation|amendment)s:?$/);
        if (under && entry.level < 2 && wordCount(term) <= 4 && (under[1] === 'amendment' ? /^\d+(?:st|nd|rd|th)$/.test(term) : wordCount(def) <= 4)) {
            const front = under[1] === 'amendment' ? `What is the ${term} Amendment?` : `What is the ${under[1]} ${under[1] === 'capital' ? 'of' : 'for'} ${term}?`;
            return this.addCard(front, def, [entry], term);
        }
        const topic = entry.topic || this.section || this.lastTerm;
        const happened = term.match(/^(published|born|died|founded|invented|discovered|written|released|signed|built|began|started|ended|formed|completed)$/i);
        if (happened && topic && DATE_ONLY.test(def)) {
            const verb = happened[1].toLowerCase();
            const about = this.withArticle(topic);
            return this.addCard(/^(?:died|began|started|ended)$/.test(verb) ? `When did ${about} ${PAST[verb]}?` : `When was ${about} ${verb}?`, def, [entry], topic);
        }
        if (GENERIC.test(term)) {
            if (!topic) {
                entry.reason = REASONS.noTopic(term);
                return this.leave(entry);
            }
            this.addCard(this.genericFront(term, topic), def, [entry], topic);
            return true;
        }
        if ((this.isCourseTitle(term) && /\d/.test(term)) || /\b(?:week|chapter|ch|lecture|unit|lesson|module)\.?\s*\d+$/i.test(term)) {
            this.section = null;
            return this.asHeading(entry);
        }
        return this.addCard(this.frontFor(term, def, kind), def, [entry], term);
    }

    // The question that fits a term and its meaning
    frontFor(term, def, kind = ':') {
        term = term.replace(/^["“”']+|["“”']+$/g, '').trim();
        if (/\?$/.test(term)) return term;
        if (this.isSpanish(def)) return term;

        // Quizzes already ask good questions about "LLM (Large Language Model)"
        if (/\([A-Z]{2,10}\)$/.test(term) || /^[A-Z]{2,10}\s*\([^)]+\)$/.test(term)) return term;
        const asked = this.asQuestion(term);
        if (asked) return asked;
        if (/^(?:(?:ctrl|control|alt|shift|insert|ins|windows|win|command|cmd|option|fn|caps ?lock|jaws|nvda|vo)\s*(?:key)?\s*\+.+|F\d{1,2})$/i.test(term)
            || (term.length < 12 && /\b(?:shortcuts?|keystrokes?|hotkeys?|commands?)\b/i.test(this.heading))) return `What does ${term} do?`;
        if (standsFor(term, def)) return `What does ${term} stand for?`;

        if (YEAR_TERM.test(term)) return `What happened in ${term}?`;
        if (DAY_TERM.test(term)) return `What happened on ${term}?`;
        const clause = this.clauseFront(term);
        if (clause) return clause;
        if (DATE_ONLY.test(def)) return `When was ${this.withArticle(term)}?`;

        if (/^(?:→|⇒|=?=>|-+>)$/.test(kind) && !(isLower(term) && isLower(def) && wordCount(def) < 3) && !/^(?:a|an|the|when|used)\s/i.test(def)) return `What does ${this.withArticle(term)} lead to?`;
        if (kind === '=' && (/[+*/^]/.test(`${term} ${def}`) || (/^[A-Z]\w?$/.test(term) && def.length <= 3))) return `What does ${term} equal?`;

        const words = wordCount(def);
        if (/^[A-Z]{2,5}$/.test(term) && words <= 3 && isLower(def)) return `What does ${term} mean?`;
        if (isLower(def) && wordCount(term) <= 3 && !/\bof\b/i.test(term)
            && ((words === 1 && !startsWithVerb(def)) || (isLower(term) && words <= 3 && !startsWithVerb(def)) || /^to \w+$/i.test(def))) {
            return `What does ${term} mean?`;
        }
        if (isName(term) && (/\b(?:people|characters?|figures|cast|leaders|scientists)\b/i.test(this.heading) || PERSON.test(def.split(/\s+/).slice(0, 9).join(' ')))) return `Who ${/\b(?:was|1\d{3})\b/.test(def) ? 'was' : 'is'} ${term}?`;
        if (isName(term) && startsWithPastVerb(def)) return `What did ${term} do?`;
        const holds = def.match(/^(needs?|requires?|contains?|includes?|uses?|has|have)\s/i);
        if (holds) {
            const verb = holds[1].toLowerCase();
            const plural = /^(?:need|require|contain|include|use|have)$/.test(verb);
            return `What ${plural ? 'do' : 'does'} ${this.withArticle(term)} ${verb === 'has' ? 'have' : plural ? verb : verb.slice(0, -1)}?`;
        }
        if (startsWithVerb(def)) return `What ${isBaseVerb(def) || isPlural(term) ? 'do' : 'does'} ${this.withArticle(term)} do?`;
        if (wordCount(term) > 9) return term;
        return this.whatIs(term);
    }

    // For "Plants need three things: ..." the term is really half a sentence
    clauseFront(term) {
        const match = term.match(/^(.{2,60}?)\s+(has|have|needs?|requires?|contains?|includes?|consists? of|produces?|uses?)\s+(.+)$/i);
        if (match && NUMBER.test(match[3])) return this.listFront(term, [], null);
        if (/^there (?:are|were)\s/i.test(term)) return this.listFront(term, [], null);
        if (/\s(?:includes?|contains?|needs?|requires?|consists? of|made of|composed of|caused by|used for)$/i.test(term)) return this.listFront(term, [], null);
        return null;
    }

    plainFront(term) {
        return /\?$/.test(term) || wordCount(term) > 6 ? term : `What should you know about ${this.withArticle(term)}?`;
    }

    whatIs(term) {
        const name = term.replace(/^(?:the term|the word)\s+/i, '');
        return `What ${isPlural(name) ? 'are' : 'is'} ${this.withArticle(name)}?`;
    }

    // Add "the" only where the notes, or the kind of word, say so. A wrong
    // article is heard every time the card comes up.
    withArticle(term) {
        if (/^(?:the|a|an|my|our|your|his|her|its|their)\s/i.test(term)) return lowerArticle(term);
        const name = this.lowerIfCommon(term);
        const lower = term.toLowerCase();
        if (/^[a-z]+(?:\s[a-z]+)?\sof\s/i.test(lower) && !/^(?:freedom|conservation|house of|university of)\b/.test(lower)) return `the ${name}`;
        if (this.source.includes(` the ${lower} `) && !isPlural(term)) return `the ${name}`;
        if (this.source.includes(` an ${lower} `)) return `an ${name}`;
        if (this.source.includes(` a ${lower} `)) return `a ${name}`;
        if (/^(?:[a-z]{3,}est|most|least|first|last|only|main|key|primary)\s/.test(lower) && !/^(?:forest|chest|test|rest|harvest|west|interest)\s/.test(lower)) return `the ${name}`;
        const last = lower.split(/\s+/).pop();
        if (A_THING.has(last)) {
            const thing = /^[A-Z][a-z]+(?: [a-z]+)*$/.test(term) && !NATIONS.test(term) ? lower : name;
            return `${/^[aeiou]/i.test(thing) ? 'an' : 'a'} ${thing}`;
        }
        if (THE_THINGS.has(last)) return `the ${/^[A-Z][a-z]+(?: [a-z]+)*$/.test(term) && !NATIONS.test(term) ? term.toLowerCase() : name}`;
        if (THE_EVENTS.has(last) && wordCount(term) > 1) return `the ${term}`;
        return name;
    }

    // Lower-case the first word when the notes do so elsewhere, or it's a plain word
    lowerIfCommon(term) {
        if (!/^[A-Z][a-z]/.test(term)) return term;
        const lowered = term[0].toLowerCase() + term.slice(1);
        const first = lowered.split(/\s+/)[0];
        // "Classical conditioning" only has its capital from starting the line
        if (/^[A-Z][a-z-]+(?: [a-z-]+)+$/.test(term) && !NATIONS.test(term)) return lowered;
        if (this.source.includes(` ${lowered.toLowerCase()} `) && new RegExp(`\\w ${escapeRegExp(lowered)}\\b`).test(this.original)) return lowered;
        return GENERIC.test(first) || COMMON_FIRST.has(first) || NUMBER.test(first) ? lowered : term;
    }

    isSpanish(text) {
        return /[¿¡ñ]/i.test(text) || /^(?:el|la|los|las|un|una|unos|unas|es|son|que|cuando|proceso|parte)\s+[a-záéíóúñ]+/i.test(text) && !/\b(?:the|of|is|and|in)\b/i.test(text);
    }

    // ----- Plain sentences -----

    readSentences(entry) {
        const sentences = splitSentences(entry.text);
        const makes = sentences.map(sentence => (REMINDER.test(sentence) ? null : this.parseSentence(sentence)));
        const canJoin = this.lastCard && !entry.blankBefore && entry.level >= (this.lastLevel || 0);

        if (!makes.some(Boolean)) {
            // "It also..." right after a card is more about the same thing
            if (canJoin && PRONOUN.test(entry.text)) {
                this.addTo(this.lastCard, [entry.text]);
                entry.state = 'used';
                return true;
            }
            return false;
        }
        let current = canJoin ? this.lastCard : null;
        sentences.forEach((sentence, n) => {
            const made = makes[n];
            if (made) {
                this.addCard(made.front, made.back, [entry], made.term);
                current = this.lastCard;
            } else if (current && PRONOUN.test(sentence)) {
                this.addTo(current, [sentence]);
            } else {
                entry.left.push({ text: sentence, reason: REMINDER.test(sentence) ? REASONS.reminder : REASONS.sentence });
            }
        });
        entry.state = 'used';
        this.lastLevel = entry.level;
        return true;
    }

    // One sentence to one card, or null. It has to be a sentence that clearly
    // says one thing about its subject; the rest is left for the person.
    parseSentence(text) {
        let sentence = text.trim().replace(/^(?:remember|note|recall|basically|also|therefore|thus|in short|in general|importantly)(?: that)?,?\s+/i, '');
        if (!/[.!]$/.test(sentence) && wordCount(sentence) < 4) return null;
        if (/\?$/.test(sentence) || wordCount(sentence) > 60) return null;
        sentence = sentence.replace(/[.!]+$/, '');

        // "In 1492, Columbus reached the Americas"
        let match = sentence.match(/^(in|on|by|during|from)\s+((?:\w+\s+)?(?:\d{1,2},?\s+)?\d{3,4}(?:s|\s*[-–]\s*\d{2,4}|\s+(?:to|until)\s+\d{4})?(?:\s*(?:BCE?|AD|CE))?),?\s+(.{8,})$/i);
        if (match) return { front: `What happened ${match[1].toLowerCase()} ${match[2]}?`, back: match[3], term: match[2] };

        match = sentence.match(/^there (?:are|were) (.+?):\s*(.+)$/i);
        if (match) return { front: `What are the ${match[1]}?`, back: match[2], term: null };

        if (/___/.test(sentence)) return null;
        match = sentence.match(/^((?:(?:el|la|los|las|un|una)\s+)?[\p{L}\s]{3,50}?)\s+(es|son|fue|fueron)\s+((?:un|una|unos|unas|el|la|los|las)\s+.+)$/iu);
        if (match) return { front: `¿Qué ${match[2].toLowerCase()} ${match[1].replace(/^(?:El|La|Los|Las|Un|Una)(?=\s)/, article => article.toLowerCase())}?`, back: match[3], term: match[1] };
        const pair = this.splitPair(sentence);
        if (pair && pair.def && pair.kind === ':') {
            const front = this.clauseFront(pair.term);
            if (front) return { front, back: pair.def, term: null };
        }
        match = sentence.match(new RegExp(`^(.{2,60}?)\\s+(has|have)\\s+((?:about |over |only |exactly )?${COUNT})\\s+([\\w'-]+(?: [\\w'-]+){0,2})$`, 'i'));
        if (match && this.isSubject(match[1])) {
            return { front: `How many ${match[4]} ${match[2].toLowerCase() === 'has' ? 'does' : 'do'} ${lowerArticle(this.lowerIfCommon(match[1]))} have?`, back: match[3], term: match[1].replace(/^(?:the|a|an)\s+/i, '') };
        }

        const verb = sentence.match(SENTENCE_VERB);
        if (!verb) return this.parseAction(sentence);
        const subject = verb[1].trim();
        const be = verb[2].toLowerCase();
        const rest = verb[3].trim();
        if (!this.isSubject(subject)) return null;
        const name = lowerArticle(this.lowerIfCommon(subject));
        const card = (front, back) => ({ front, back, term: subject.replace(/^(?:the|a|an)\s+/i, '') });

        if (/^(?:not|also|always|often|usually|sometimes|never|very|too|so|more|less|now|still|just|only|really|quite)\b/i.test(rest)) {
            const after = rest.match(/^(?:also|often|usually|sometimes|always)\s+(.+)$/i);
            if (!after) return null;
            const again = this.parseSentence(`${subject} ${be} ${after[1]}`);
            return again && { ...again, back: again.back };
        }

        match = rest.match(/^(?:defined as|described as|known to be|considered(?: to be)?|referred to as)\s+(.+)$/i);
        if (match) return card(`What ${be} ${name}?`, match[1]);
        match = rest.match(/^(?:called|known as|named|nicknamed)\s+(.+)$/i);
        if (match) return card(`What ${be} ${name} called?`, match[1]);
        match = rest.match(/^(made (?:up )?of|composed of|divided into|responsible for|measured in|based on|related to|surrounded by|controlled by|caused by|produced by|triggered by|powered by|covered (?:in|with|by)|formed (?:by|from)|derived from|named after|famous for|known for)\s+(.+)$/i);
        if (match) return card(`What ${be} ${name} ${match[1].toLowerCase()}?`, match[2]);
        match = rest.match(/^(?:located|found|situated|stored|produced|made|formed)\s+((?:in|at|on|inside|within|near|between|under|above|along|around|next to|outside)\s+.+)$/i);
        if (match && !/^(?:in|on)\s+(?:\w+\s+)?(?:\d{1,2},?\s+)?\d{4}\b/i.test(match[1])) return card(`Where ${be} ${name} ${rest.split(/\s/)[0].toLowerCase()}?`, match[1]);
        match = rest.match(/^used\s+(to|for|in|as|by)\s+(.+)$/i);
        if (match) return card(`What ${be} ${name} used ${match[1].toLowerCase() === 'to' ? 'for' : match[1].toLowerCase()}?`, match[1].toLowerCase() === 'to' ? `To ${match[2]}` : match[2]);
        match = rest.match(/^(\w+(?:ed|en|wn|lt|nt|ght|de|ng|un))\s+(?:(?:in|on|at) )((?:\w+\s+)?(?:\d{1,2},?\s+)?\d{3,4}(?:\s*(?:BCE?|AD|CE))?)$/i);
        if (match) return card(`When ${be} ${name} ${match[1].toLowerCase()}?`, match[2]);
        match = rest.match(/^(discovered|invented|written|founded|created|painted|composed|signed|led|developed|proposed|designed|built|won|directed|established|introduced)\s+by\s+(.+?)(?:\s+in\s+(\d{4}))?$/i);
        if (match) return card(`Who ${match[1].toLowerCase()} ${name}?`.replace(/^Who written/, 'Who wrote'), match[3] ? `${match[2]}, in ${match[3]}` : match[2]);

        match = rest.match(/^(\w+(?:ed|en|wn|ught|ung|un|elt|ept|ade))\s+by\s+(.+)$/i);
        if (match) return card(isName(match[2]) && /ed$/i.test(match[1]) ? `Who ${match[1].toLowerCase()} ${name}?` : `What ${be} ${name} ${match[1].toLowerCase()} by?`, match[2]);

        const person = isName(subject) && PERSON.test(rest.split(/\s+/).slice(0, 9).join(' '));
        if (person) return card(`Who ${be} ${subject}?`, rest);
        if (!this.namesSomething(rest, subject, be)) return null;
        return card(`What ${be} ${name}?`, rest);
    }

    isSubject(subject) {
        return wordCount(subject) <= 9 && !/[,;:()]/.test(subject.replace(/\([^)]*\)$/, '')) && !NOT_A_SUBJECT.test(subject)
            && !/\b(?:it|them|that|which|who|when|because|if|but|then|and then|not|should|must|can|will|homework|exam|quiz|test)\b/i.test(subject)
            && !REMINDER.test(subject);
    }

    // After "X is", is this a name for X ("a process that...") or only a
    // remark about it ("important for...")?
    namesSomething(rest, subject, be) {
        const words = rest.toLowerCase().replace(/[^\p{L}\p{N}\s'-]/gu, ' ').split(/\s+/).filter(Boolean);
        const first = words[0];
        if (/^(?:a|an|the|one|any|when|where|how|what|anything|something|someone|another|two|three|four|five|six|seven|eight|nine|ten|\d.*)$/.test(first)) return true;
        const strong = /^the\s/i.test(subject) || /\bof\b/i.test(subject);
        if (strong && /^[A-Z0-9]/.test(rest)) return true;
        if (NOT_A_NAME.has(first) || /(?:ing|ed|ly|ful|ous|less|able|ible|ant|ent)$/.test(first) && (words.length === 1 || /^(?:to|for|in|on|at|by|with|from|because|and|as|when|than|of|if|during)$/.test(words[1]))) return false;
        if (words.length === 1) return strong || (/^are|were$/.test(be) && /s$/.test(first));
        if (/^(?:to|for|in|on|at|by|with|from|because|as|when|than|during|within|inside|before|after|without|into|across|through|about)$/.test(words[1])) return strong || /s$/.test(first);
        return !/^(?:in|on|at|by|with|from|for|to|because|as|like|under|over|between|this|that|these|those|it|there|here|up|down|out|due)$/.test(first);
    }

    // Sentences built on another verb than "is": "DNA stands for...", "The
    // nucleus controls...", "Marie Curie discovered..."
    parseAction(sentence) {
        const card = (front, back, subject) => ({ front, back, term: subject.replace(/^(?:the|a|an)\s+/i, '') });
        let match = sentence.match(/^(.{1,70}?)\s+(means?|symbolizes?|represents?|needs?|requires?|stands? for|refers? to|consists? of|contains?|includes?)\s+(?:that\s+)?(.+)$/i);
        if (match && this.isSubject(match[1])) {
            const verb = match[2].toLowerCase();
            const name = lowerArticle(this.lowerIfCommon(match[1]));
            if (/^refers? to/.test(verb)) return card(this.whatIs(match[1]), match[3], match[1]);
            const plural = /^(?:mean|symbolize|represent|need|require|stand|consist|contain|include)(?: |$)/.test(verb);
            return card(`What ${plural ? 'do' : 'does'} ${name} ${verb.replace(/^(mean|symbolize|represent|need|require|stand|consist|contain|include)s?/, '$1')}?`, match[3], match[1]);
        }
        match = sentence.match(/^(.{2,70}?)\s+(occurs?|happens?|takes? place|begins?|starts?|ends?)\s+(when|in|at|inside|within|after|before|during|on|with)\s+(.+)$/i);
        if (match && this.isSubject(match[1])) {
            const verb = match[2].toLowerCase();
            const plural = /^(?:occur|happen|take place|begin|start|end)$/.test(verb);
            const join = match[3].toLowerCase();
            const time = /^(?:when|after|before|during)$/.test(join) || /^(?:in|on|at)$/.test(join) && /\d{3,4}|\b(?:spring|summer|fall|autumn|winter|night|day|morning|January|February|March|April|May|June|July|August|September|October|November|December)\b/i.test(match[4]);
            if (join !== 'with' && !/^(?:begins?|starts?|ends?)$/.test(verb) || time) {
                return card(`${time ? 'When' : 'Where'} ${plural ? 'do' : 'does'} ${lowerArticle(this.lowerIfCommon(match[1]))} ${verb.replace(/^(occur|happen|take|begin|start|end)s?/, '$1')}?`, `${join} ${match[4]}`, match[1]);
            }
        }
        match = sentence.match(/^(.{2,70}?)\s+(?:began|started|lasted from)\s+(?:in|on)?\s*(.*?\d{3,4})\s+(?:and|to|until)\s+(?:ended\s+(?:in|on)\s+)?(.*?\d{3,4})$/i);
        if (match && this.isSubject(match[1])) return card(`When did ${lowerArticle(match[1])} begin and end?`, `It began in ${match[2]} and ended in ${match[3]}`, match[1]);
        match = sentence.match(/^(.{2,40}?)\s+(boils|melts|freezes|evaporates|condenses)\s+at\s+(.+)$/i);
        if (match && this.isSubject(match[1])) return card(`At what temperature does ${lowerArticle(match[1])} ${match[2].toLowerCase().replace(/s$/, '')}?`, match[3], match[1]);
        match = sentence.match(/^(.{2,70}?)\s+(began|started|ended|died|occurred|happened|took place|opened|closed|landed|fell)\s+(?:in|on)\s+(.*\b\d{3,4}\b.*)$/i);
        if (match && this.isSubject(match[1]) && wordCount(match[3]) <= 6 && !/\sand\s/.test(match[3])) {
            return card(`When did ${lowerArticle(match[1])} ${PAST[match[2].toLowerCase()]}?`, match[3], match[1]);
        }
        // "Marie Curie discovered radium"
        for (let n = 1, words = sentence.split(/\s+/); n <= Math.min(6, words.length - 2); n++) {
            const did = PAST[words[n].toLowerCase()];
            const subject = words.slice(0, n).join(' ');
            if (!did || !this.isSubject(subject) || /^(?:is|are|was|were|be|been|has|had|have|by|the|a|an|of)$/i.test(words[n - 1])) continue;
            if (/^(?:by|in|on|at|from|with|to|as|during|after|before|when|because)$/i.test(words[n + 1])) break;
            return card(`What did ${lowerArticle(subject)} ${did}?`, words.slice(n + 1).join(' '), subject);
        }
        // "The nucleus controls the cell", "Enzymes speed up reactions"
        const words = sentence.split(/\s+/);
        for (let n = 1; n <= Math.min(5, words.length - 2); n++) {
            const subject = words.slice(0, n).join(' ');
            const verb = words[n].toLowerCase();
            const plural = isPlural(subject);
            if (plural ? !BASE_VERBS.has(verb) : !THIRD_VERBS.has(verb)) continue;
            if (!this.isSubject(subject) || /^(?:of|a|an|the|in|to|for)$/i.test(words[n - 1])) continue;
            const name = /^(?:the|a|an)\s/i.test(subject) ? lowerArticle(subject) : this.withArticle(subject);
            return card(`What ${plural ? 'do' : 'does'} ${name} do?`, words.slice(n).join(' '), subject);
        }
        return null;
    }

    // More about a card that is already made
    addTo(card, texts) {
        const stop = text => (/[.!?]$/.test(text) ? text : `${text}.`);
        card.back = this.tidyBack([stop(card.back), stop(this.tidyBack(texts))]);
    }

    // ----- Finishing touches -----

    tidy(text) {
        // A row of underscores is read out one by one, so say "blank"
        const clean = text.replace(/_{3,}/g, 'blank').replace(/\s+/g, ' ').trim();
        // Not "pH" or "mRNA"
        if (!/^(?:[a-z]{3,}|a|an|to|in|on|at|by|of|it|if|is|no|up|as|go|do|be|we)(?=[\s,'-])/.test(clean) && !/^[a-z]{3,}$/.test(clean)) return clean;
        return clean.charAt(0).toUpperCase() + clean.slice(1);
    }

    // A list reads as one line: "Prophase, metaphase, anaphase, telophase".
    // The card shows and speaks everything as a single paragraph.
    tidyBack(back) {
        const parts = (Array.isArray(back) ? back : [back]).map(part => part.replace(/\s+/g, ' ').trim()).filter(Boolean);
        if (parts.length < 2) return this.tidy(parts[0] || '').replace(/([^.])\.$/, (all, last) => (/[.!?]\s/.test(parts[0]) || /\b[A-Z]$|\betc$/.test(parts[0].slice(0, -1)) ? all : last));
        const isSentence = part => /[.!?]$/.test(part);
        if (parts.some(isSentence)) return parts.map(part => this.tidy(isSentence(part) ? part : `${part}.`)).join(' ');
        const short = parts.every(part => wordCount(part) <= 4 && !/[,;:]/.test(part));
        return this.tidy(parts.map(part => part.replace(/[,;]$/, '')).join(short ? ', ' : '; '));
    }
}

// ----- Words the reader goes by -----

const REASONS = {
    noAnswer: 'This question has no answer after it. Put the answer on the next line.',
    options: 'This is a choice for a question, but nothing says which choice is right.',
    alone: 'This is on its own, with nothing to say what it means. Add a colon and the meaning after it.',
    sentence: 'SparkDeck could not tell what to ask about this. Try a term, then a colon, then what it means.',
    reminder: 'This looks like a class reminder, not something to study.',
    link: 'This is only a link.',
    noTopic: label => `This gives the ${label.toLowerCase()}, but not of what. Put the topic on the line above it.`
};

const TABLE_TITLES = /^(?:term|terms|word|words|vocab(?:ulary)?|concept|key term|definition|definitions|meaning|description|explanation|question|answer|front|back|example|examples|function|role|location|structure|organelle|part|name|date|year|event|significance|importance|person|who|what|when|where|why|symbol|unit|formula|type|category|translation|english|spanish|french|german|notes|details|cause|effect|country|capital)s?$/i;
const ANSWER_LABEL = /^(?:a|ans|answer)\s*\d*\s*[:.)\-–]\s*/i;
const ANSWER_KEY = /^(?:answers?|answer key|key|solutions?)\s*:?$/i;
const COMMAND = /^(?:define|list|name|identify|give|state|describe|explain|compare|outline|summarize|discuss)\s/i;
const PRONOUN = /^(?:it|its|they|their|them|he|she|his|her|this|these|those|both|also|for example|for instance|e\.g\.|such as|which|that)\b/i;
const NOT_A_SUBJECT = /^(?:it|its|they|their|them|he|she|his|her|hers|we|our|you|your|i|my|this|these|those|that|there|here|what|who|when|where|why|how|which|if|although|though|because|since|while|as|after|before|during|in|on|at|by|with|from|for|to|and|but|or|so|then|however|some|many|most|several|few|both|each|every|one of|another|other|others|such|next|first|second|finally|today|tomorrow|please)\b/i;
const REMINDER = /^(?:homework|hw|assignments?|reminders?|to[- ]?do|office hours|due(?: date)?|exam date|midterm|syllabus|don'?t forget|bring|see you|no class)\b|\b(?:is|are) due\b|\bdue (?:on|by|date|tomorrow|today|next|this|mon|tue|wed|thu|fri|sat|sun)\w*\b|\b(?:exam|test|quiz|midterm|final) (?:is )?(?:on|next|this|tomorrow|(?:mon|tues|wednes|thurs|fri|satur|sun)day)\b|^\W*ask (?:the |my |your )?(?:prof|teacher|instructor|ta\b)|\b(?:next|this) (?:week|class|time),? we\b|\bread (?:chapters?|pages?|pp?\.)\s*\d/i;
const REMARK = /^(?:remember|note|nb|n\.b\.|important|key (?:point|idea|fact)|main idea|tip|recall|fun fact|fact|hint|warning|know this|must know|big idea)$/i;
const ASIDE = /^(?:examples?|ex|e\.g\.?|i\.e\.?|for example|such as|mnemonic|memory trick|hint)\s*[:\-–]/i;
const GENERIC = /^(?:nursing considerations|considerations|interventions|complications|contraindications|dosage|diagnosis|onset|prevention|signs and symptoms|functions?|roles?|purposes?|jobs?|locations?|structures?|definitions?|meanings?|examples?|causes?|effects?|symptoms?|signs|treatments?|cures?|dates?|authors?|formulas?|symbols?|abbreviations?|advantages?|disadvantages?|pros|cons|benefits|risks|characteristics?|features?|properties|types?|kinds?|uses?|units?|origins?|synonyms?|antonyms?|results?|significance|importance|impact|parts?|components?|steps?|stages?|phases?|who|what|when|where|why|how|key people|main idea|theme|themes|setting|characters?|goals?|members?|ingredients|side effects|risk factors|inputs?|outputs?|products?|reactants?)$/i;
const COUNT = '(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|twenty|\\d[\\d,.]*)';
const NUMBER = /^(?:the\s+)?(?:two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|\d{1,2}|several|main|major|key)\b/i;
const MONTH = '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\\.?';
const YEAR = '(?:c\\.\\s*|circa\\s+)?\\d{3,4}s?(?:\\s*[-–]\\s*\\d{2,4})?(?:\\s*(?:bce?|ad|ce))?';
const YEAR_TERM = new RegExp(`^(?:${MONTH}\\s+)?${YEAR}$`, 'i');
const DAY_TERM = new RegExp(`^${MONTH}\\s+\\d{1,2}(?:st|nd|rd|th)?(?:,?\\s+\\d{3,4})?$`, 'i');
const DATE_ONLY = new RegExp(`^(?:in |on )?(?:(?:${MONTH}\\s+(?:\\d{1,2}(?:st|nd|rd|th)?,?\\s+)?)?${YEAR}|${MONTH}\\s+\\d{1,2})\\.?$`, 'i');
const PERSON = /\b(?:president|king|queen|emperor|empress|author|writer|poet|scientist|physicist|chemist|biologist|mathematician|astronomer|philosopher|psychologist|physician|doctor|nurse|inventor|explorer|general|leader|founder|activist|artist|painter|composer|musician|singer|actor|economist|politician|minister|pope|saint|ruler|dictator|chancellor|senator|judge|lawyer|teacher|engineer|architect|father of|mother of|person|man|woman|abolitionist|suffragist|reformer|theorist|historian|protagonist|antagonist|narrator|hero|heroine|villain|cousin|brother|sister|wife|husband|son|daughter|mother|father|friend|servant|detective|soldier|neighbou?r|\w+(?:ologist|ician|icist|omist|emist|osopher|onaut))\b/i;
const SENTENCE_VERB = /^(.{1,90}?)\s+(is|are|was|were)\s+(.+)$/i;
const NOT_A_NAME = new Set('set made used kept given shown seen done born known important essential necessary useful helpful common rare large small big tiny long short high low hard easy difficult different similar equal available possible able unable good bad better best worse worst true false full empty open closed hot cold warm cool red blue green yellow white black clear dark light heavy fast slow old new young strong weak active inactive present absent due part'.split(' '));
const NATIONS = /^(?:American|Mexican|African|Asian|European|Indian|Italian|Russian|Roman|Greek|French|German|English|British|Irish|Spanish|Chinese|Japanese|Korean|Dutch|Latin|Native|Victorian|Christian|Jewish|Islamic|Golgi|Krebs|Doppler|Punnett|Pavlovian|Freudian|Newtonian|Marxist)\b/;
const COMMON_FIRST = new Set('capital largest smallest longest highest first last main powerhouse boiling melting freezing speed number amount process basic order rules rule laws levels layers branches states elements ways reasons methods signs organelles organs planets bones muscles vitamins minerals nutrients'.split(' '));
const THE_THINGS = new Set('nucleus nucleolus cytoplasm cytoskeleton heart brain liver stomach pancreas spleen bladder esophagus trachea pharynx larynx diaphragm skin skull spine femur tibia fibula humerus aorta retina cornea iris pupil cochlea cerebellum cerebrum hippocampus amygdala hypothalamus thalamus brainstem medulla cortex branch lobe membrane wall apparatus reticulum system gland vacuole atmosphere stratosphere troposphere mantle crust equator sun moon'.split(' '));
const A_THING = new Set('ribosome lysosome chloroplast centriole centrosome peroxisome neuron axon dendrite synapse enzyme hormone kidney lung ventricle atrium valve vein artery capillary cell tissue organ joint ligament tendon muscle bone gene allele chromosome chromatid gamete zygote embryo virus bacterium antibody antigen vaccine atom molecule ion isotope electron proton neutron catalyst acid base solvent solute solution mixture compound element joule newton watt volt ohm ampere hertz variable function algorithm array string loop class object database server router perceptron epoch byte bit inhibitor receptor substrate neurotransmitter transmitter metaphor simile noun verb adjective adverb pronoun preposition conjunction syllable sonnet haiku stanza monopoly tariff budget triangle square rectangle circle polygon angle fraction decimal predator producer consumer decomposer herbivore carnivore omnivore ecosystem habitat biome volcano glacier peninsula island democracy republic monarchy schema reflex'.split(' '));
const THE_EVENTS = new Set('revolution war act treaty empire constitution amendment renaissance enlightenment reformation movement depression dynasty river ocean sea theorem era crusades senate compromise doctrine proclamation'.split(' '));

const BASE_VERBS = new Set(('abduct absorb adapt aid allow attach attack attract balance bind block boost break breathe bring build burn capture carry catalyze cause change check clean coat collect combine communicate compare connect contain control convert coordinate copy cover create cut deactivate decrease defend define deliver describe destroy detect determine digest direct dissolve divide drive eat eliminate enable encourage enforce engulf enter exchange expand explain extend fight filter flex focus form generate give govern grow guide handle hold help improve increase influence inhibit insulate interpret join keep kill link lower lubricate maintain make manufacture measure modify move need neutralize organize output oversee pass perform predict prevent process produce protect provide pump push raise receive recognize recycle reduce regulate release remove repair repel replace replicate require return rotate separate seek send show signal slow sort speed split spread squash stimulate store strengthen supply support surround synthesize track transfer translate transmit transport trap trigger turn use')
    .split(' '));
const third = verb => (/(?:s|x|ch|sh|ss|z)$/.test(verb) ? `${verb}es` : /[^aeiou]y$/.test(verb) ? `${verb.slice(0, -1)}ies` : `${verb}s`);
const THIRD_VERBS = new Set([...BASE_VERBS].map(third).concat('does', 'goes', 'packages', 'breaks', 'acts', 'works', 'lines', 'houses', 'serves'));
// A few past forms, with the form that goes after "did"
const PAST = {
    began: 'begin', started: 'start', ended: 'end', died: 'die', occurred: 'occur', happened: 'happen', 'took place': 'take place', opened: 'open', closed: 'close', landed: 'land', fell: 'fall',
    discovered: 'discover', invented: 'invent', wrote: 'write', painted: 'paint', founded: 'found', led: 'lead', developed: 'develop', proposed: 'propose', formulated: 'formulate', composed: 'compose', built: 'build', designed: 'design', signed: 'sign', created: 'create', won: 'win', defeated: 'defeat', conquered: 'conquer', introduced: 'introduce', published: 'publish', established: 'establish', explored: 'explore', proved: 'prove', studied: 'study', described: 'describe', organized: 'organize', coined: 'coin', found: 'find', showed: 'show', argued: 'argue', believed: 'believe', claimed: 'claim', became: 'become', passed: 'pass', invaded: 'invade', banned: 'ban', declared: 'declare', ruled: 'rule', helped: 'help', caused: 'cause', gave: 'give', made: 'make'
};

function escapeRegExp(text) {
    return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// "BONES OF THE ARM" as a title, without the capitals
function calm(title) {
    return wordCount(title) > 1 && title.length > 7 && title === title.toUpperCase() && !/\d/.test(title)
        ? title[0] + title.slice(1).toLowerCase() : title;
}

function wordCount(text) {
    return text.trim().split(/\s+/).filter(Boolean).length;
}

function isLower(text) {
    return /^[a-zà-ÿ]/.test(text);
}

function lowerArticle(text) {
    return text.replace(/^(?:The|A|An|My|Our|Your|His|Her|Its|Their)(?=\s)/, article => article.toLowerCase());
}

// "Marie Curie", "George Washington", "Martin Luther King Jr."
function isName(text) {
    const words = text.replace(/^(?:Dr|Mr|Mrs|Ms|St|Sir|King|Queen|President)\.?\s+/, 'X ').split(/\s+/);
    return words.length > 1 && words.length < 6 && !/^(?:The|A|An)$/.test(words[0])
        && words.every(word => /^[A-Z][\w.'’-]*$/.test(word) || /^(?:of|the|de|la|van|von|da|di|al|bin|ibn|v\.|vs\.?)$/.test(word))
        && !THE_EVENTS.has(words[words.length - 1].toLowerCase()) && !THE_THINGS.has(words[words.length - 1].toLowerCase());
}

function isPlural(text) {
    const head = text.replace(/\s*\([^)]*\)/g, '').split(/\s+(?:of|in|for|to|from|on|that|by|with|and their)\s+/i)[0].trim().split(/\s+/).pop().toLowerCase().replace(/[^a-zà-ÿ'-]/g, '');
    if (/^(?:mitochondria|bacteria|fungi|nuclei|alveoli|villi|phenomena|criteria|people|children|men|women|teeth|feet|mice|data|media|algae|larvae|vertebrae|stimuli|cacti|ova|taxa|spectra)$/.test(head)) return true;
    if (/^(?:mathematics|physics|economics|politics|genetics|ethics|statistics|linguistics|diabetes|rabies|measles|herpes|news|series|species|lens|gas|bias|canvas|atlas|texas|kansas|arkansas|christmas|pancreas|always|this|yes|pus|plus|menopause|homeostasis|thermodynamics|electronics|gymnastics|kinetics|mechanics|dynamics|aids|james|charles|paris|athens|wales)$/.test(head)) return false;
    return /[a-z]s$/.test(head) && !/(?:ss|us|is|ous)$/.test(head);
}

function firstWord(text) {
    return text.toLowerCase().split(/\s+/)[0].replace(/[^a-z-]/g, '');
}

function startsWithVerb(text) {
    const words = text.split(/\s+/);
    // "Squashes values" is known by its verb, "outlines the plan" by its shape
    const shaped = /^[a-z-]+[^su'\W]s\s+(?:the|a|an|its|their|your|our|you|us|it|them|up|down|out|off|away|into|how|what|who|whether|all|each|both)\s/i.test(text);
    return words.length > 1 && (shaped || THIRD_VERBS.has(firstWord(text)) || isBaseVerb(text)) && !/^(?:of|for|in|that|which|who|and|or|is|are|made|used)$/i.test(words[1]);
}

// "Speed up reactions", but not "control center" or "store of energy"
function isBaseVerb(text) {
    const words = text.toLowerCase().split(/\s+/);
    if (!BASE_VERBS.has(words[0]) || words.length < 2) return false;
    return /^(?:the|a|an|up|down|out|off|in|into|away|on|over|your|our|its|their|all|and)$/.test(words[1]) || /s$/.test(words[words.length > 2 ? 2 : 1]) || /s$/.test(words[1]);
}

function startsWithPastVerb(text) {
    const word = firstWord(text);
    return Boolean(PAST[word]) || (/ed$/.test(word) && wordCount(text) > 2) || /^(?:led|fought|became|won|ruled|gave|made|took|ran|sailed|freed|was|were|had)$/.test(word);
}

// Does the meaning spell out the letters of the term? "DNA", "deoxyribonucleic acid"
function standsFor(term, def) {
    if (!/^[A-Z][A-Za-z0-9]{1,7}$/.test(term) || (term.match(/[A-Z]/g) || []).length < 2) return false;
    const letters = term.toLowerCase().replace(/[^a-z]/g, '');
    const words = def.toLowerCase().replace(/[^a-z\s-]/g, '').split(/[\s-]+/).filter(Boolean);
    const main = words.filter(word => !/^(?:of|the|and|for|a|an|in|to|with)$/.test(word));
    if (!main.length || main.length > letters.length || main[0][0] !== letters[0]) return false;
    if (main.length === letters.length || words.length === letters.length) {
        const initials = list => list.map(word => word[0]).join('');
        return initials(main) === letters || initials(words) === letters;
    }
    let at = 0;
    for (const letter of main.join('')) if (letter === letters[at]) at++;
    return at === letters.length && main.length > 0 && main.join('').length > letters.length * 2 && main.length >= letters.length - 2 && letters.includes(main[main.length - 1][0]);
}

function splitSentences(text) {
    // No lookbehind: a script with one in it does not load at all on iOS before 16.4
    const guarded = text.replace(/\b(e\.g|i\.e|etc|vs|v|Dr|Mr|Mrs|Ms|St|Mt|Jr|Sr|Fig|approx|ca|c|No|[A-Z]|U\.S|a\.m|p\.m)\.(?=\s)/g, '$1\u0001');
    return guarded.replace(/([.!?]["”’)]?)\s+(?=["“(]?[A-Z0-9])/g, '$1\u0002').split('\u0002').map(part => part.replace(/\u0001/g, '.').trim()).filter(Boolean);
}

if (typeof module !== 'undefined') module.exports = { NotesReader };
