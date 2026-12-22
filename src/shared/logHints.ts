import type { LogEntry } from './types.ts'

/** Packages that provide commands people often use without loading them. */
const COMMAND_PACKAGE: Record<string, string> = {
  includegraphics: 'graphicx', graphicspath: 'graphicx', resizebox: 'graphicx', scalebox: 'graphicx', rotatebox: 'graphicx',
  textcolor: 'xcolor', definecolor: 'xcolor', colorbox: 'xcolor', rowcolor: 'colortbl', cellcolor: 'colortbl',
  href: 'hyperref', url: 'hyperref', hypersetup: 'hyperref', autoref: 'hyperref', nameref: 'hyperref',
  cref: 'cleveref', Cref: 'cleveref', enquote: 'csquotes', lipsum: 'lipsum', blindtext: 'blindtext',
  toprule: 'booktabs', midrule: 'booktabs', bottomrule: 'booktabs', multirow: 'multirow',
  text: 'amsmath', dfrac: 'amsmath', tfrac: 'amsmath', eqref: 'amsmath', operatorname: 'amsmath', DeclareMathOperator: 'amsmath',
  intertext: 'amsmath', mathbb: 'amssymb', mathfrak: 'amssymb', therefore: 'amssymb', square: 'amssymb', lesssim: 'amssymb',
  theoremstyle: 'amsthm', qedhere: 'amsthm', bm: 'bm', SI: 'siunitx', si: 'siunitx', qty: 'siunitx', num: 'siunitx', unit: 'siunitx',
  citep: 'natib', citet: 'natib', textcite: 'biblatex', parencite: 'biblatex', autocite: 'biblatex', footcite: 'biblatex',
  addbibresource: 'biblatex', printbibliography: 'biblatex', geometry: 'geometry', setmainfont: 'fontspec', euro: 'eurosym',
  onehalfspacing: 'setspace', doublespacing: 'setspace', setstretch: 'setspace', captionof: 'caption', subcaptionbox: 'subcaption',
  lstinputlisting: 'listings', lstset: 'listings', tikz: 'tikz', usetikzlibrary: 'tikz', todo: 'todonotes', includepdf: 'pdfpages',
  gls: 'glossaries', makeglossaries: 'glossaries', fancyhead: 'fancyhdr', fancyhf: 'fancyhdr', lhead: 'fancyhdr', setlist: 'enumitem'
}

const ENVIRONMENT_PACKAGE: Record<string, string> = {
  align: 'amsmath', gather: 'amsmath', multline: 'amsmath', cases: 'amsmath', pmatrix: 'amsmath', bmatrix: 'amsmath', split: 'amsmath',
  proof: 'amsthm', tikzpicture: 'tikz', axis: 'pgfplots', tabularx: 'tabularx', longtable: 'longtable', landscape: 'pdflscape',
  lstlisting: 'listings', minted: 'minted', algorithm: 'algorithm', algorithmic: 'algpseudocode', subfigure: 'subcaption',
  subtable: 'subcaption', wrapfigure: 'wrapfig', multicols: 'multicol', comment: 'comment', threeparttable: 'threeparttable',
  spacing: 'setspace', adjustbox: 'adjustbox', tcolorbox: 'tcolorbox', CJK: 'CJKutf8'
}

/** The unknown command of an "Undefined control sequence" error: the last thing TeX read before it stopped. */
export function undefinedCommand(context: string | undefined): string | undefined {
  return /(\\(?:[A-Za-z@]+|[^A-Za-z@\s]))\s*$/.exec(context?.split('\n')[0] ?? '')?.[1]
}

type Rule = [RegExp, string | ((m: RegExpExecArray, e: LogEntry) => string)]

const ERRORS: Rule[] = [
  [
    /^Undefined control sequence/,
    (_m, e) => {
      const cmd = undefinedCommand(e.context)
      if (!cmd) return 'LaTeX does not know a command on this line. Check its spelling, or load the package it belongs to.'
      const pkg = COMMAND_PACKAGE[cmd.slice(1)]
      if (pkg) return `${cmd} belongs to a package that is not loaded. Add \\usepackage{${pkg}} before \\begin{document}.`
      return `LaTeX does not know the command ${cmd}. Check its spelling, or load the package it belongs to with \\usepackage{…}.`
    }
  ],
  [
    /^LaTeX Error: Environment (\S+) undefined/,
    (m) => {
      const pkg = ENVIRONMENT_PACKAGE[m[1].replace(/\*$/, '')]
      if (pkg) return `The ${m[1]} environment belongs to a package that is not loaded. Add \\usepackage{${pkg}} before \\begin{document}.`
      return `LaTeX does not know the environment "${m[1]}". Check its spelling, or load the package it belongs to.`
    }
  ],
  [
    /File `([^']+)\.(sty|cls)' not found/,
    (m) =>
      `The ${m[2] === 'cls' ? 'document class' : 'package'} "${m[1]}" is not installed. Check the spelling of its name; if it is right, install it with TeX Live Utility.`
  ],
  [
    /^Package \S+ Error: File `([^']+)' not found|^LaTeX Error: File `([^']+\.(?:png|jpe?g|pdf|eps))' not found/i,
    (m) => `The picture "${m[1] ?? m[2]}" is not in the project at this place. Check the folder and file name, including capital letters.`
  ],
  [/^LaTeX Error: File `([^']+)' not found/, (m) => `There is no file "${m[1]}" in the project. Check the folder and file name; paths start at the main document's folder.`],
  [
    /^File ended while scanning use of \\@s?xverbatim/,
    'A \\begin{verbatim} is never ended. Add \\end{verbatim} on a line of its own.'
  ],
  [
    /^File ended while scanning|^Runaway argument/,
    'A { or [ is opened but never closed, so LaTeX read on to the end of the file. Add the missing } or ] after the text it belongs to.'
  ],
  [/^Paragraph ended before (\\\S+) was complete/, 'A { was not closed before the next empty line. Add the missing }, and remove any empty line inside the braces.'],
  [/^Emergency stop: no legal \\end found/, 'The document never ends. Add \\end{document} as the last line of the main file.'],
  [/^LaTeX Error: Missing \\begin\{document\}/, 'There is text before the document starts. Add \\begin{document} above the first text, or remove stray characters from the preamble.'],
  [
    /^LaTeX Error: \\begin\{([^}]+)\}(?: on input line (\d+))? ended by \\end\{([^}]+)\}/,
    (m) =>
      m[1] === 'document'
        ? `There is an \\end{${m[3]}} without a matching \\begin{${m[3]}}. Add the beginning or remove the end.`
        : `The \\begin{${m[1]}}${m[2] ? ` on line ${m[2]}` : ''} is still open here. Add \\end{${m[1]}} before this \\end{${m[3]}}.`
  ],
  [
    /^Missing \$ inserted/,
    'Something here only works in formulas, such as _ , ^ or \\alpha, or a $ was not closed. Put the formula between $ signs, or write \\_ for a plain underscore.'
  ],
  [/^(?:Extra \}, or forgotten|Too many \}'s)/, 'There is a } without a matching {. Remove it, or add the missing { before the text.'],
  [/^Missing [{}] inserted/, 'The curly braces before this point do not match. Check that every { has its }.'],
  [/^Extra alignment tab/, 'This table row has more columns than the table allows. Remove an &, add a column to the table definition, or end the row above with \\\\.'],
  [/^Misplaced alignment tab character &/, 'An & separates columns and only works in tables and aligned formulas. For a plain "and" sign write \\&.'],
  [/^(?:You can't use|Illegal parameter|Parameters? .*)?.*macro parameter character #/, 'A # has a special meaning in LaTeX. For a plain number sign write \\#.'],
  [/Unicode character (.+?) \(U\+[0-9A-F]+\)/, (m) => `pdfLaTeX cannot print the character ${m[1]}. Use a LaTeX command for it, or choose XeLaTeX or LuaLaTeX in the build settings with a font that contains it.`],
  [/^LaTeX Error: Option clash for package (\S+?)\.?$/, (m) => `The package ${m[1]} is loaded twice with different options. Keep one \\usepackage line for it and put all options there.`],
  [/perhaps a missing \\item/, 'Text inside a list has to follow an \\item. Add \\item before it, or remove the empty list.'],
  [/^LaTeX Error: Lonely \\item/, 'An \\item only works inside a list. Put it between \\begin{itemize} and \\end{itemize}.'],
  [/^Display math should end with \$\$|^LaTeX Error: Bad math environment delimiter/, 'A formula is not ended the way it was started, or contains an empty line. Remove empty lines inside it and check that \\[ is ended by \\].'],
  [/^Double (super|sub)script/, (m) => `Two ${m[1] === 'super' ? 'exponents (^)' : 'indices (_)'} follow each other. Group them with braces, for example a^{b^c}.`],
  [/^LaTeX Error: Unknown graphics extension: \.?(\w+)/, (m) => `LaTeX cannot place .${m[1]} pictures. Save the picture as PDF, PNG or JPG and use that file.`],
  [/The font "([^"]+)" cannot be found/, (m) => `The font "${m[1]}" is not installed on this Mac under that name. Check the spelling in Font Book, or choose another font.`],
  [/^Font .* not loadable/, 'LaTeX could not load this font. Check its name, or choose another font.'],
  [/^(?:Missing number|Illegal unit of measure)/, 'A size or number is missing or has no unit. Write lengths with a unit, for example 5cm or 0.5\\textwidth.'],
  [/^LaTeX Error: There's no line here to end/, 'A \\\\ or \\newline stands where there is no text line to end. Remove it; an empty line starts a new paragraph.'],
  [/^LaTeX Error: \\caption outside float/, 'A \\caption only works inside a figure or table environment. Move it there, or use \\captionof from the caption package.'],
  [/^LaTeX Error: Command (\\\S+) (?:already defined|undefined)/, (m, e) => (/already defined/.test(e.message) ? `${m[1]} exists already. Choose another name, or use \\renewcommand to replace it.` : `${m[1]} does not exist yet. Use \\newcommand instead of \\renewcommand.`)],
  [/^LaTeX Error: Can be used only in preamble/, 'This command has to come before \\begin{document}. Move it up there.'],
  [/^LaTeX Error: Not in outer par mode/, 'A figure or table cannot stand inside another box, such as a minipage or a table. Move it out, or use [H] from the float package.'],
  [/^LaTeX Error: Too many unprocessed floats/, 'Too many figures and tables are waiting for a place. Add \\clearpage somewhere before this point.'],
  [/^TeX capacity exceeded/, 'LaTeX ran out of memory, almost always because a command calls itself without end. Check your own commands near this line.'],
  [/Did you forget a semicolon/i, 'A TikZ command is not finished. End every \\draw, \\node or \\fill with a semicolon.'],
  [/(?:invoke|enable).*-?shell[- ]escape|-shell-escape/i, 'This package runs another program. If you trust the document, allow shell escape in the build settings.'],
  [/^Emergency stop/, 'LaTeX had to give up at this point. Look at the last lines you changed, or at the raw log below.'],
  [/^Bibliography file '([^']+)'/, (m) => `The bibliography cannot be printed because "${m[1]}" is not in the project. Check the file name in \\addbibresource or \\bibliography.`],
  [/^(?:Biber|BibTeX): .*(?:syntax error|I was expecting)/, 'An entry in the .bib file is not written correctly, often because of a missing comma or } at the end of the line before.'],
  [/^BibTeX: I couldn't open database file/, 'The bibliography file does not exist. Check its name in \\bibliography{…}.'],
  [/^BibTeX: I couldn't open style file/, 'This bibliography style is not installed. Check its name in \\bibliographystyle{…}.']
]

const WARNINGS: Rule[] = [
  [/^Missing character/, 'These characters are left out of the PDF because the font does not contain them. Choose another font, or replace the characters.'],
  [/^Reference `([^']+)' .*undefined/, (m) => `No \\label{${m[1]}} exists, so the PDF shows ?? here. Check the spelling of the label.`],
  [/^Citation [`']([^']+)' .*undefined/, (m) => `LaTeX found no bibliography entry "${m[1]}". Check the spelling of the key, and whether the .bib file has errors.`],
  [/^Label `([^']+)' multiply defined/, (m) => `Two places use the label "${m[1]}", so references may point to the wrong one. Rename one of them.`],
  [/I didn't find a database entry for/, 'A cited key is missing from the .bib file. Check its spelling.']
]

const BOXES: Rule[] = [
  [/^Overfull \\hbox/, 'This line sticks out into the margin. Rephrase it, or allow a break in a long word with \\-.'],
]

/** One friendly sentence for the messages people meet most, or undefined for all others. */
export function explainLogEntry(e: LogEntry): string | undefined {
  for (const [re, text] of e.level === 'error' ? ERRORS : e.level === 'warning' ? WARNINGS : BOXES) {
    const m = re.exec(e.message)
    if (m) return typeof text === 'string' ? text : text(m, e)
  }
  return undefined
}
