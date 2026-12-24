#!/usr/bin/env node
// Generates syntaxes/tcl.tmLanguage.json.
//
// The grammar is written here in JavaScript (String.raw regexes) because
// hand-writing TextMate regexes inside JSON strings means double escaping
// every backslash, which is unreadable for Tcl ($, [, {, \ everywhere).
//
//   node scripts/build-grammar.js          -> writes the JSON file
//   node scripts/build-grammar.js --check  -> fails if the JSON is stale (CI)
'use strict';

const fs = require('fs');
const path = require('path');

const r = String.raw;
const words = (list) => list.trim().split(/\s+/).join('|');

// A command word starts a command: not preceded by a char that would make it
// part of a larger word ($var, -option, ns::cmd, file.ext).
const CMD_START = r`(?<![-\w$:.@])`;
const CMD_END = r`(?![-\w:.@])`;

// Where Tcl starts a command: line start, after `;`, `[` or `{` (script
// bodies), or after an Itcl access modifier (`public variable x`). Builtins,
// Tk commands and most keywords are only highlighted there, so arguments that
// happen to be command names (`puts after`, `set text ""`, `dict set`) are not.
const CMD_POS = r`(?:^|(?<=[;\[{])|(?<=public |private |protected ))[ \t]*`;
// Optional command-position prefix for rules that also match elsewhere: it
// makes them start at the same column as the keyword rules, so the rule
// listed first in `script` wins.
const LEAD = r`(?:${CMD_POS})?`;

const COMMENT_BEGIN = r`(?:^[ \t]*|(?<=;)[ \t]*|(?<=\{)(?:[ \t]+|(?=#(?:[ \t]|$))))(#)`;

// Tcl names: ns::name, ::ns::name, plain name.
const NAME = r`(?:::)?[A-Za-z_][A-Za-z0-9_]*(?:::[A-Za-z0-9_]+)*`;

// A bare word: no space, quote, brace, bracket, dollar or backslash.
const BARE = r`[^\s{}\[\]";$\\]+`;

// End of a command: a separator, a closing bracket, or a line end with no backslash before it.
const CMD_STOP = r`(?=[;\]}])|(?<![\\\n])$`;

// Scopes picked so that the GitHub theme colors them like the bitwisecook Tcl extension
const VAR = 'variable.tcl';
// Not `variable.parameter.function`: the GitHub themes draw that one in the default text color.
const PARAM = 'variable.parameter.tcl';
const SUB = 'entity.name.function.subcommand.tcl';
const KEY = 'variable.key.tcl';
const BUILTIN = 'keyword.control.builtin.tcl';
// string.quoted.double gives the standard string color in themes; child rules (variable, command)
// still get their own scope colors because TextMate applies the most-specific matching rule.
// tokenTypes in package.json sets "string.quoted.double.tcl": "other" so VS Code treats these
// tokens as ordinary code, keeping bracket-matching and auto-completion inside strings.
const STRING = 'string.quoted.double.tcl';
const ESCAPE = r`\\(?:x[0-9A-Fa-f]{1,2}|u[0-9A-Fa-f]{1,4}|U[0-9A-Fa-f]{1,8}|[0-7]{1,3}|.)`;
const DOLLAR = 'support.type.variable.indicator.tcl punctuation.definition.variable.tcl';

// ---------------------------------------------------------------------------
// Keyword lists (Tcl 8.6 / Tk 8.6)
// ---------------------------------------------------------------------------
const CONTROL = words(`
  if for foreach lmap while switch break continue return
  error catch try throw yield yieldto tailcall exit
`);

// Clause words of if / try: highlighted wherever they appear.
const CONTROL_CLAUSES = words(`then elseif else on trap finally`);

const DECLARATIONS = words(`
  global upvar uplevel variable namespace package source apply coroutine
  rename interp
`);

const BUILTINS = words(`
  after append array binary cd chan clock close concat dict encoding eof eval
  exec expr fblocked fconfigure fcopy file fileevent flush format gets glob
  incr info join lappend lassign lindex linsert list llength lrange lrepeat
  lreplace lreverse lsearch lset lsort open pid puts pwd read regexp regsub
  scan seek set socket split string subst tell time trace unset update
  vwait zlib unknown auto_execok auto_load auto_mkindex history load
  parray pkg_mkIndex refchan tcl_findLibrary
  dom domDoc domNode tdom expat
`);

const OO = words(`
  oo::class oo::define oo::objdefine oo::object oo::copy oo::abstract
  oo::singleton oo::configurable oo::Slot self next nextto my method constructor destructor
  classvariable link callback mymethod initialise initialize definitionnamespace property
  superclass mixin filter forward unexport export deletemethod renamemethod
  itcl::class itcl::body itcl::configbody itcl::code itcl::scope
  itcl::delete itcl::find itcl::local inherit common
`);
const OO_ACCESS = words(`public private protected`);

const TK_WIDGETS = words(`
  button canvas checkbutton entry frame label labelframe listbox menu
  menubutton message panedwindow radiobutton scale scrollbar spinbox text
  toplevel
  ttk::button ttk::checkbutton ttk::combobox ttk::entry ttk::frame
  ttk::label ttk::labelframe ttk::menubutton ttk::notebook ttk::panedwindow
  ttk::progressbar ttk::radiobutton ttk::scale ttk::scrollbar ttk::separator
  ttk::sizegrip ttk::spinbox ttk::treeview
`);

const TK_COMMANDS = words(`
  pack grid place bind bindtags bell clipboard destroy event focus font grab
  image lower raise option selection send tk tkwait winfo wm
  tk_messageBox tk_getOpenFile tk_getSaveFile tk_chooseColor
  tk_chooseDirectory tk_popup tk_dialog tk_optionMenu tk_setPalette
  tk_bisque tk_focusNext tk_focusPrev ttk::style ttk::setTheme
  ttk::themes
`);

// Methods of tDOM documents and nodes: `$doc documentElement`, `$node selectNodes`.
const TDOM_METHODS = words(`
  documentElement getElementsByTagName getElementsByTagNameNS getElementById createElement
  createElementNS createCDATASection createTextNode createComment createProcessingInstruction
  createDocumentFragment importNode renameNode getDefaultOutputMethod publicId systemId
  internalSubset indent omit-xml-declaration encoding standalone mediaType cdataSectionElements
  selectNodesNamespaces deleteXPathCache toXSLTcmd transform xslt nodeType nodeName nodeValue
  hasChildNodes childNodes childNodesLive parentNode firstChild lastChild nextSibling
  previousSibling ownerDocument hasAttribute getAttribute setAttribute attributes attributeNames
  removeAttribute hasAttributeNS getAttributeNS setAttributeNS removeAttributeNS appendChild
  insertBefore replaceChild removeChild delete cloneNode appendFromList appendFromScript
  insertBeforeFromScript appendXML selectNodes find child descendant ancestor fsibling psibling
  root target data text prefix namespaceURI getBaseURI baseURI localName getLine getColumn
  getByteIndex asList asXML asCanonicalXML asHTML asText asJSON asTclValue jsonType toXPath
  disableOutputEscaping precedes normalize simpleTranslate
`);

// Subcommands of info object and info class.
const INFO_OO = words(`
  call class constructor creator definition definitionnamespace destructor filters forward
  instances isa methods methodtype mixins namespace properties subclasses superclasses variables vars
`);

// Subcommands of ensemble commands, by scope of the command name.
const ENSEMBLES = {
  [BUILTIN]: {
    string: `bytelength cat compare equal first index insert is last length map match range
      repeat replace reverse tolower totitle toupper trim trimleft trimright wordend wordstart`,
    dict: `append create exists filter for get getdef getwithdefault incr info keys lappend
      map merge remove replace set size unset update values with`,
    array: `anymore default donesearch exists for get names nextelement set size startsearch
      statistics unset`,
    info: `args body class cmdcount cmdtype commands complete constant consts coroutine default
      errorstack exists frame functions globals hostname level library loaded locals
      nameofexecutable object patchlevel procs script sharedlibextension tclversion vars`,
    file: `atime attributes channels copy delete dirname executable exists extension home
      isdirectory isfile join link lstat mkdir mtime nativename normalize owned pathtype
      readable readlink rename rootname separator size split stat system tail tempdir
      tempfile tildeexpand type volumes writable`,
    chan: `blocked close configure copy create eof event flush gets names pending pipe pop
      postevent push puts read seek tell truncate`,
    clock: `add clicks format microseconds milliseconds scan seconds`,
    binary: `decode encode format scan`,
    encoding: `convertfrom convertto dirs names system`,
    trace: `add info remove variable vdelete vinfo`,
    zlib: `adler32 compress crc32 decompress deflate gunzip gzip inflate push stream`,
    after: `cancel idle info`,
    update: `idletasks`,
    dom: `parse createDocument createDocumentNS createDocumentNode createNodeCmd attachDocument
      detachDocument setResultEncoding setStoreLineColumn setNameCheck setTextCheck
      setObjectCommands isName isNCName isQName isCharData isBMPCharData isComment isCDATA
      isPIName isPIValue isHTML5CustomName clearString featureinfo fromScriptContext`,
  },
  'keyword.other.oo.tcl': {
    self: `call caller class filter method namespace next object target`,
  },
  'keyword.other.tcl': {
    namespace: `children code current delete ensemble eval exists export forget import inscope
      origin parent path qualifiers tail unknown upvar which`,
    package: `forget ifneeded names present prefer provide require unknown vcompare versions
      vsatisfies`,
    interp: `alias aliases bgerror cancel children create debug delete eval exists expose hidden
      hide invokehidden issafe limit marktrusted recursionlimit share slaves target transfer`,
  },
  'support.function.tk': {
    winfo: `atom atomname cells children class colormapfull containing depth exists fpixels
      geometry height id interps ismapped manager name parent pathname pixels pointerx
      pointerxy pointery reqheight reqwidth rgb rootx rooty screen screencells screendepth
      screenheight screenmmheight screenmmwidth screenvisual screenwidth server toplevel
      viewable visual visualid visualsavailable vrootheight vrootwidth vrootx vrooty width x y`,
    wm: `aspect attributes client colormapwindows command deiconify focusmodel forget frame
      geometry grid group iconbitmap iconify iconmask iconname iconphoto iconposition
      iconwindow manage maxsize minsize overrideredirect positionfrom protocol resizable
      sizefrom stackorder state title transient withdraw`,
    font: `actual configure create delete families measure metrics names`,
    image: `create delete height inuse names type types width`,
    event: `add delete generate info`,
    grab: `current release set status`,
    tk: `appname busy caret fontchooser inactive print scaling sysnotify systray
      useinputmethods windowingsystem`,
    'ttk::style': `configure element layout lookup map theme`,
    pack: `configure content forget info propagate slaves`,
    grid: `anchor bbox columnconfigure configure content forget info location propagate
      remove rowconfigure size slaves`,
    place: `configure content forget info slaves`,
    clipboard: `append clear get`,
    selection: `clear get handle own`,
    option: `add clear get readfile`,
  },
};

// `set <name> {` on its own line is SQL when the name says so.
const SQL_VAR_NAME = r`(?:::)?(?:[A-Za-z_]\w*::)*\w*(?i:sql|query|stmt)\w*`;

// Math functions of expr (Tcl 8.6).
const EXPR_FUNCTIONS = words(`
  abs acos asin atan atan2 bool ceil cos cosh double entier exp floor fmod
  hypot int isqrt log log10 max min pow rand round sin sinh sqrt srand tan
  tanh wide
`);

// SQLite Tcl interface methods whose argument is SQL text.
const SQLITE_SQL_METHODS = words(`eval onecolumn exists query query1`);

// Other methods of an SQLite connection (`db transaction {...}`, `db close`).
const SQLITE_METHODS = words(`
  transaction close function collate nullvalue changes total_changes
  last_insert_rowid busy timeout errorcode backup restore incrblob interrupt
  enable_load_extension cache authorizer progress profile trace trace_v2
  update_hook commit_hook rollback_hook wal_hook preupdate unlock_notify
  serialize deserialize status config version copy
`);

// Database handles: names where `db` stands as a word, with or without `$`
// and namespace: `db`, `db2`, `db_main`, `dbConn`, `user_db`, `userdb` (at
// the end), `mDb`, `userDb`, `DB`, `myDB`, `$::app::db`. Not inside another
// word (`$sandbox`, `feedback`, `odbc`). Any other `x eval {...}`
// (`$c eval`, `$interp eval`) is Tcl code.
const DB_WORD = r`(?:(?<![A-Za-z])db(?![a-z])|db(?![\w])|(?<![A-Z])D[bB](?![a-z]))`;
const DB_HANDLE = r`(?:::)?(?:[A-Za-z_]\w*::)*[A-Za-z0-9_]*${DB_WORD}[A-Za-z0-9_]*(?![\w:])`;

// First word of an SQL statement: used to recognise SQL bodies.
const SQL_START = words(`
  select insert update delete replace create drop alter with pragma begin
  commit end rollback savepoint release attach detach vacuum analyze explain
  reindex values upsert
`);

const SQL_KEYWORDS = words(`
  abort action add after all alter always analyze as asc attach autoincrement
  before begin by cascade case cast check collate column commit conflict
  constraint create cross current current_date current_time current_timestamp
  database default deferrable deferred delete desc detach distinct do drop
  each else end escape except exclude exclusive exists explain fail filter
  first following for foreign from full generated group groups having if
  ignore immediate index indexed initially inner insert instead intersect
  into join key last left limit match materialized natural no nothing nulls
  of offset on order others outer over partition plan pragma preceding
  primary query raise range recursive references reindex release rename
  replace restrict returning right rollback row rows savepoint select set
  strict table temp temporary then ties to transaction trigger unbounded
  union unique update using vacuum values view virtual when where window
  with without rowid
`);

const SQL_OPERATOR_WORDS = words(`and or not is isnull notnull in like glob regexp match between`);
const SQL_TYPES = words(`integer int text real blob numeric boolean varchar char double float date datetime`);
const SQL_CONSTANTS = words(`null true false`);
const SQL_FUNCTIONS = words(`
  abs avg changes char coalesce count date datetime glob group_concat hex
  ifnull iif instr json json_array json_extract json_object last_insert_rowid
  length like likely lower ltrim max min nullif printf quote random
  randomblob replace round rtrim soundex sqlite_version strftime string_agg
  substr substring sum time total total_changes trim typeof unicode unlikely
  upper zeroblob julianday unixepoch row_number rank dense_rank ntile lag
  lead first_value last_value nth_value format concat concat_ws
`);

// A simple argument word: variable, bracketed command, braced or bare word.
const ARG = r`\$${NAME}(?:\([^)\s]*\))?|\[[^\[\]]*\]|\{[^{}]*\}|${BARE}`;
const ARG_CAPTURE = { patterns: [{ include: '#arguments' }] };

// A variable name, or a braced list of them as in foreach.
const VAR_LIST = { patterns: [{ include: '#variable-name' }] };

// Region from a command name to the end of the command, a final array argument adds patterns
function command(begin, ...captures) {
  const extra = Array.isArray(captures[captures.length - 1]) ? captures.pop() : [];
  const beginCaptures = {};
  captures.forEach((c, i) => {
    if (c) {
      beginCaptures[i + 1] = typeof c === 'string' ? { name: c } : c;
    }
  });
  return {
    begin,
    beginCaptures,
    end: CMD_STOP,
    patterns: [...extra.map((include) => ({ include })), { include: '#arguments' }],
  };
}

// From the start of a definition to the end of its braced parameter list.
function parameterList(head, ...names) {
  const beginCaptures = {};
  names.forEach((name, i) => { beginCaptures[i + 1] = { name }; });
  beginCaptures[names.length + 1] = { name: 'punctuation.section.block.begin.tcl' };
  return {
    begin: r`${LEAD}${CMD_START}${head}[ \t]+(\{)`,
    beginCaptures,
    end: r`\}`,
    endCaptures: { 0: { name: 'punctuation.section.block.end.tcl' } },
    patterns: [{ include: '#parameters' }],
  };
}

// A named definition: with a braced parameter list, or a single bare parameter (`proc f args {...}`).
function definition(head, ...names) {
  const captures = {};
  [...names, PARAM].forEach((name, i) => { captures[i + 1] = { name }; });
  return [
    parameterList(head, ...names),
    { match: r`${LEAD}${CMD_START}${head}(?:[ \t]+(${BARE}))?`, captures },
  ];
}

// ---------------------------------------------------------------------------
// Grammar
// ---------------------------------------------------------------------------
const grammar = {
  $schema: 'https://raw.githubusercontent.com/martinring/tmlanguage/master/tmlanguage.json',
  name: 'Tcl',
  scopeName: 'source.tcl',
  fileTypes: ['tcl', 'tk', 'tm', 'itcl', 'itk'],
  firstLineMatch: r`^#!.*\b(?:tclsh|wish|expect)`,
  patterns: [{ include: '#script' }],
  injections: {
    'L:meta.bind.tk -comment': { patterns: [{ include: '#bind-percent' }] },
  },
  repository: {
    script: {
      patterns: [
        { include: '#comment' },
        { include: '#line-continuation' },
        { include: '#sqlite-call-braced' },
        { include: '#sqlite-call-quoted' },
        { include: '#sql-assignment-braced' },
        { include: '#sql-assignment-quoted' },
        { include: '#sql-assignment-multiline' },
        { include: '#set-dict' },
        { include: '#sqlite-command' },
        { include: '#proc-definition' },
        { include: '#method-definition' },
        { include: '#class-definition' },
        { include: '#namespace-definition' },
        { include: '#bind-command' },
        { include: '#variable-commands' },
        { include: '#info-oo' },
        { include: '#my-variable' },
        { include: '#my-call' },
        { include: '#ensembles' },
        { include: '#keywords' },
        { include: '#tk' },
        { include: '#tdom-method' },
        { include: '#builtins' },
        { include: '#other-command' },
        { include: '#variable' },
        { include: '#command-substitution' },
        { include: '#string' },
        { include: '#for-condition' },
        { include: '#expr-braces' },
        { include: '#braces' },
        { include: '#escape' },
        { include: '#tk-event' },
        { include: '#widget-path' },
        { include: '#option' },
        { include: '#terminator' },
      ],
    },

    // The body of a braced word. Tcl counts braces first, so a `"`, `[` or
    // comment inside braces never runs past the closing `}`.
    'braced-script': {
      patterns: [
        { include: '#comment-line' },
        { include: '#comment-in-braces' },
        { include: '#string-in-braces' },
        { include: '#command-substitution-in-braces' },
        { include: '#script' },
      ],
    },

    // `#` is a comment only where a command starts: line start, after `;`,
    // or right after the `{` of a script body (`if {$x} { # note`). After `{`
    // a space is required before or after `#` so that `{#ff0000}` stays data.
    comment: {
      name: 'comment.line.number-sign.tcl',
      begin: COMMENT_BEGIN,
      beginCaptures: { 1: { name: 'punctuation.definition.comment.tcl' } },
      // A trailing backslash continues the comment on the next line.
      // (vscode-textmate appends "\n" to each line: `$` also matches after it.)
      end: r`(?<![\\\n])$`,
    },

    // A whole comment line ignores brackets, so a brace in it never closes the block.
    'comment-line': {
      name: 'comment.line.number-sign.tcl',
      begin: r`^[ \t]*(#)`,
      beginCaptures: { 1: { name: 'punctuation.definition.comment.tcl' } },
      end: r`(?<![\\\n])$`,
    },

    // Inside braces Tcl counts braces before anything else, even in comments:
    // the comment stops at the `}` that closes the body.
    'comment-in-braces': {
      name: 'comment.line.number-sign.tcl',
      begin: COMMENT_BEGIN,
      beginCaptures: { 1: { name: 'punctuation.definition.comment.tcl' } },
      end: r`(?<![\\\n])$|(?=\})`,
      patterns: [{ include: '#balanced-braces-in-comment' }],
    },

    'balanced-braces-in-comment': {
      begin: r`\{`,
      end: r`\}|(?<![\\\n])$`,
      patterns: [{ include: '#balanced-braces-in-comment' }],
    },

    'line-continuation': {
      name: 'constant.character.escape.line-continuation.tcl',
      match: r`\\$`,
    },

    terminator: {
      name: 'punctuation.terminator.tcl',
      match: ';',
    },

    escape: {
      name: 'constant.character.escape.tcl',
      match: ESCAPE,
    },

    variable: {
      patterns: [
        {
          // $arr(index) -- the index may itself contain substitutions.
          name: 'meta.variable.array.tcl',
          begin: r`(\$)(${NAME})(\()`,
          beginCaptures: {
            1: { name: DOLLAR },
            2: { name: VAR },
            3: { name: 'punctuation.section.array.begin.tcl' },
          },
          end: r`\)`,
          endCaptures: { 0: { name: 'punctuation.section.array.end.tcl' } },
          patterns: [
            { include: '#variable' },
            { include: '#command-substitution' },
            { include: '#escape' },
          ],
        },
        {
          name: VAR,
          match: r`(\$)${NAME}`,
          captures: { 1: { name: DOLLAR } },
        },
        {
          // ${any name}
          name: VAR,
          match: r`(\$\{)[^}]*(\})`,
          captures: {
            1: { name: 'support.type.variable.indicator.tcl punctuation.definition.variable.begin.tcl' },
            2: { name: 'punctuation.definition.variable.end.tcl' },
          },
        },
      ],
    },

    'command-substitution': {
      name: 'meta.command-substitution.tcl',
      begin: r`\[`,
      beginCaptures: { 0: { name: 'punctuation.section.substitution.begin.tcl' } },
      end: r`\]`,
      endCaptures: { 0: { name: 'punctuation.section.substitution.end.tcl' } },
      patterns: [{ include: '#script' }],
    },

    // Inside braces a `[` is not special to Tcl (`set open {[}`), so it
    // must not run past the closing brace.
    'command-substitution-in-braces': {
      name: 'meta.command-substitution.tcl',
      begin: r`\[`,
      beginCaptures: { 0: { name: 'punctuation.section.substitution.begin.tcl' } },
      end: r`\]|(?=\})`,
      endCaptures: { 0: { name: 'punctuation.section.substitution.end.tcl' } },
      patterns: [{ include: '#braced-script' }],
    },

    // A double quote opens a string only at the start of a word.
    // Only the text gets the string scope, so variables and commands inside keep their colors.
    string: {
      begin: r`(?<![^\s;\[{])"`,
      beginCaptures: { 0: { name: `${STRING} punctuation.definition.string.begin.tcl` } },
      end: '"',
      endCaptures: { 0: { name: `${STRING} punctuation.definition.string.end.tcl` } },
      patterns: [
        { include: '#string-escape' },
        { include: '#variable' },
        { include: '#command-substitution' },
        { include: '#string-text' },
      ],
    },

    // Same as string, inside braces: a quote there is literal to Tcl, so the string stops at the closing brace.
    'string-in-braces': {
      begin: r`(?<![^\s;\[{])"`,
      beginCaptures: { 0: { name: `${STRING} punctuation.definition.string.begin.tcl` } },
      end: r`"|(?=\})`,
      endCaptures: { 0: { name: `${STRING} punctuation.definition.string.end.tcl` } },
      patterns: [
        { include: '#string-escape' },
        { include: '#variable' },
        { include: '#command-substitution-in-braces' },
        { include: '#balanced-braces-in-string' },
        { include: '#string-text' },
      ],
    },

    'string-escape': {
      patterns: [
        { name: `${STRING} constant.character.escape.line-continuation.tcl`, match: r`\\$` },
        { name: `${STRING} constant.character.escape.tcl`, match: ESCAPE },
      ],
    },

    'string-text': {
      name: STRING,
      match: r`[^"\\$\[{}]+|.`,
    },

    'balanced-braces-in-string': {
      name: STRING,
      begin: r`\{`,
      end: r`\}`,
      patterns: [
        { include: '#escape' },
        { include: '#variable' },
        { include: '#balanced-braces-in-string' },
      ],
    },

    // Braced words are scripts, lists or expressions: highlight as script.
    braces: {
      name: 'meta.block.tcl',
      begin: r`\{`,
      beginCaptures: { 0: { name: 'punctuation.section.block.begin.tcl' } },
      end: r`\}`,
      endCaptures: { 0: { name: 'punctuation.section.block.end.tcl' } },
      patterns: [{ include: '#braced-script' }],
    },

    // set name { on its own line: a key value table, the first word of each line is a key.
    'set-dict': {
      begin: r`${CMD_POS}((?:::)?set)[ \t]+(${NAME})[ \t]+(\{)[ \t]*$`,
      beginCaptures: {
        1: { name: BUILTIN },
        2: { name: VAR },
        3: { name: 'punctuation.section.block.begin.tcl' },
      },
      end: r`\}`,
      endCaptures: { 0: { name: 'punctuation.section.block.end.tcl' } },
      patterns: [
        { include: '#comment-line' },
        { match: r`^[ \t]*(${BARE})(?=[ \t]+[^\s#])`, captures: { 1: { name: KEY } } },
        { include: '#variable' },
        { include: '#string-in-braces' },
        { include: '#braces' },
        { include: '#escape' },
      ],
    },

    // proc name {a {b default} args} body
    'proc-definition': {
      patterns: definition(r`(proc)[ \t]+([^\s{}\[\];]+)`,
        'storage.type.function.tcl', 'entity.name.function.tcl'),
    },

    // method name {args} body, self method name {args} body, constructor {args} body
    'method-definition': {
      patterns: [
        ...definition(r`(self)[ \t]+(method)[ \t]+([^\s{}\[\];]+)`,
          'keyword.other.oo.tcl', 'storage.type.function.method.tcl', 'entity.name.function.method.tcl'),
        ...definition(r`(method|itcl::body)[ \t]+([^\s{}\[\];]+)`,
          'storage.type.function.method.tcl', 'entity.name.function.method.tcl'),
        parameterList(r`(constructor)`, 'keyword.other.oo.tcl'),
      ],
    },

    // Inside the braces of a parameter list: a name, or a {name default} pair.
    parameters: {
      patterns: [
        { include: '#line-continuation' },
        {
          begin: r`(\{)[ \t]*([^\s{}"\\]+)?`,
          beginCaptures: { 1: { name: 'punctuation.section.block.begin.tcl' }, 2: { name: PARAM } },
          end: r`\}`,
          endCaptures: { 0: { name: 'punctuation.section.block.end.tcl' } },
          // The default value is literal text: no variable or command is substituted in it.
          patterns: [{ include: '#string-in-braces' }, { include: '#braces' }, { include: '#escape' }],
        },
        { name: PARAM, match: r`[^\s{}"\\]+` },
      ],
    },

    'class-definition': {
      patterns: [
        {
          match: r`${LEAD}${CMD_START}(oo::class|oo::singleton|oo::abstract|oo::configurable)[ \t]+(create)[ \t]+([^\s{}\[\];]+)`,
          captures: {
            1: { name: 'storage.type.class.tcl' },
            2: { name: 'keyword.other.tcl' },
            3: { name: 'entity.name.type.class.tcl' },
          },
        },
        {
          match: r`${LEAD}${CMD_START}(oo::define|itcl::class)[ \t]+([^\s{}\[\];]+)`,
          captures: {
            1: { name: 'storage.type.class.tcl' },
            2: { name: 'entity.name.type.class.tcl' },
          },
        },
        // The definition word after the object is highlighted by its own rule.
        {
          match: r`${LEAD}${CMD_START}(oo::objdefine)[ \t]+(${ARG})(?=[ \t]+(?:self[ \t]+)?method[ \t])`,
          captures: { 1: { name: 'keyword.other.oo.tcl' }, 2: ARG_CAPTURE },
        },
      ],
    },

    'namespace-definition': {
      match: r`${LEAD}${CMD_START}(namespace)[ \t]+(eval)[ \t]+([^\s{}\[\];]+)`,
      captures: {
        1: { name: 'keyword.other.namespace.tcl' },
        2: { name: 'keyword.other.namespace.tcl' },
        3: { name: 'entity.name.namespace.tcl' },
      },
    },

    keywords: {
      patterns: [
        command(r`${CMD_POS}((?:::)?(?:${CONTROL}))${CMD_END}`, 'keyword.control.tcl'),
        command(r`${CMD_POS}((?:::)?(?:${DECLARATIONS}))${CMD_END}`, 'keyword.other.tcl'),
        // Access modifiers are not regions: the command after them starts its own.
        { match: r`${CMD_POS}(${OO_ACCESS})${CMD_END}`, captures: { 1: { name: 'keyword.other.oo.tcl' } } },
        command(r`${CMD_POS}(${OO})${CMD_END}`, 'keyword.other.oo.tcl'),
      ],
    },

    'control-clause': {
      name: 'keyword.control.tcl',
      match: r`${LEAD}${CMD_START}(?:${CONTROL_CLAUSES})${CMD_END}`,
    },

    builtins: command(r`${CMD_POS}((?:::)?(?:${BUILTINS}))${CMD_END}`, BUILTIN),

    tk: {
      patterns: [
        command(r`${CMD_POS}((?:::)?(?:${TK_WIDGETS}))${CMD_END}`, 'support.class.widget.tk'),
        command(r`${CMD_POS}((?:::)?(?:${TK_COMMANDS}))${CMD_END}`, 'support.function.tk'),
      ],
    },

    // Any other command: its arguments are never highlighted as commands.
    'other-command': command(r`${CMD_POS}(?=[^\s#;\]}\\])`),

    // Everything after the command name, up to the end of the command.
    arguments: {
      patterns: [
        { include: '#line-continuation' },
        { include: '#control-clause' },
        { include: '#variable' },
        { include: '#command-substitution' },
        { include: '#string' },
        { include: '#for-condition' },
        { include: '#expr-braces' },
        { include: '#braces' },
        { include: '#escape' },
        { include: '#tk-event' },
        { include: '#widget-path' },
        { include: '#option' },
      ],
    },

    // Subcommand of an ensemble: dict create, string map, namespace current.
    ensembles: {
      patterns: Object.entries(ENSEMBLES).flatMap(([scope, list]) =>
        Object.entries(list).map(([name, subs]) =>
          command(r`${CMD_POS}((?:::)?${name})[ \t]+(${words(subs)})${CMD_END}`, scope, SUB))),
    },

    // Commands whose arguments name variables, such as set, unset, foreach and array set.
    'variable-commands': {
      patterns: [
        command(r`${CMD_POS}((?:::)?(?:set|incr|append|lappend|lset))[ \t]+(${NAME})(?=[ \t(]|$)`, BUILTIN, VAR),
        command(r`${CMD_POS}((?:::)?(?:unset|lassign))${CMD_END}`, BUILTIN, null, ['#variable-name']),
        command(r`${CMD_POS}((?:::)?(?:variable|global))${CMD_END}`, 'keyword.other.tcl', null, ['#variable-name']),
        command(r`${CMD_POS}(classvariable)${CMD_END}`, 'keyword.other.oo.tcl', null, ['#variable-name']),
        command(r`${CMD_POS}((?:::)?(?:foreach|lmap))[ \t]+(${NAME}|\{[^{}]*\})(?=[ \t]|$)`, 'keyword.control.tcl', VAR_LIST),
        command(r`${CMD_POS}((?:::)?array)[ \t]+(${words(ENSEMBLES[BUILTIN].array)})[ \t]+(${NAME})(?=[ \t(]|$)`, BUILTIN, SUB, VAR),
        command(r`${CMD_POS}((?:::)?info)[ \t]+(exists)[ \t]+(${NAME})(?=[ \t(]|$)`, BUILTIN, SUB, VAR),
      ],
    },

    'variable-name': {
      name: VAR,
      match: r`(?<![^ \t{])(?!-)${NAME}(?=[ \t}]|$|[;\]])`,
    },

    // tDOM method calls: `$node selectNodes //a`, `$node @href`, `domNode $node asXML`.

    'tdom-method': {
      patterns: [
        command(r`${CMD_POS}(\$)(${NAME})[ \t]+(${TDOM_METHODS}|@[\w:-]+)${CMD_END}`, DOLLAR, VAR, SUB),
        command(r`${CMD_POS}((?:::)?dom(?:Doc|Node))[ \t]+(${ARG})[ \t]+(${TDOM_METHODS}|@[\w:-]+)${CMD_END}`,
          BUILTIN, ARG_CAPTURE, SUB),
      ],
    },

    // TclOO introspection: info object methods, info class instances.
    'info-oo': command(r`${CMD_POS}((?:::)?info)[ \t]+(object|class)[ \t]+(${INFO_OO})${CMD_END}`, BUILTIN, SUB, SUB),

    // my variable a b: every name is a variable.
    'my-variable': command(r`${CMD_POS}(my)[ \t]+(variable)${CMD_END}`, 'keyword.other.oo.tcl', 'entity.name.function.method.tcl', ['#variable-name']),

    // my method args: the method name is highlighted like a function.
    'my-call': command(r`${CMD_POS}(my)[ \t]+(${BARE})`, 'keyword.other.oo.tcl', 'entity.name.function.method.tcl'),

    // -----------------------------------------------------------------------
    // Expressions: the braced argument of expr, if, elseif and while.
    // -----------------------------------------------------------------------
    'expr-braces': {
      name: 'meta.block.tcl meta.expression.tcl',
      begin: r`(?<=\bexpr[ \t]+|\bif[ \t]+|\belseif[ \t]+|\bwhile[ \t]+)\{`,
      beginCaptures: { 0: { name: 'punctuation.section.block.begin.tcl' } },
      end: r`\}`,
      endCaptures: { 0: { name: 'punctuation.section.block.end.tcl' } },
      patterns: [{ include: '#expr-body' }],
    },

    // for {init} {CONDITION} {step} {body}: the second argument is an expression.
    // A begin/end rule consumes the init arg as a forward match (not a lookbehind),
    // which handles init args that contain nested braces such as ${var}.
    'for-condition': {
      begin: r`(?<=\bfor[ \t]+)\{(?:[^{}]|\{[^{}]*\})*\}[ \t]+(\{)`,
      beginCaptures: { 1: { name: 'punctuation.section.block.begin.tcl' } },
      end: r`\}`,
      endCaptures: { 0: { name: 'punctuation.section.block.end.tcl' } },
      contentName: 'meta.block.tcl meta.expression.tcl',
      patterns: [{ include: '#expr-body' }],
    },

    'expr-body': {
      patterns: [
        { include: '#variable' },
        { include: '#command-substitution-in-braces' },
        { include: '#string-in-braces' },
        {
          // nested parentheses-free braces: a literal operand
          begin: r`\{`,
          beginCaptures: { 0: { name: 'punctuation.section.block.begin.tcl' } },
          end: r`\}`,
          endCaptures: { 0: { name: 'punctuation.section.block.end.tcl' } },
          patterns: [{ include: '#braced-script' }],
        },
        { include: '#escape' },
        {
          match: r`\b(${EXPR_FUNCTIONS})[ \t]*(?=\()`,
          captures: { 1: { name: 'entity.name.function.math.tcl' } },
        },
        { name: 'keyword.operator.wordlike.tcl', match: r`(?<![\w$:.])(?:eq|ne|in|ni|lt|gt|le|ge)(?![\w:.])` },
        { name: 'constant.language.boolean.tcl', match: r`(?<![\w$:.])(?:true|false|yes|no|on|off)(?![\w:.(])` },
        { name: 'keyword.operator.expression.tcl', match: r`\*\*|==|!=|<=|>=|<<|>>|&&|\|\||[-+*/%<>!~^&|?:]` },
      ],
    },

    // -----------------------------------------------------------------------
    // Tk events and bind scripts
    // -----------------------------------------------------------------------
    // `<Control-s>`, `<Button-1>`, `<<ComboboxSelected>>`
    'tk-event': {
      name: 'constant.other.event.tk',
      match: r`(?<=[\s{"])(?:<<[A-Za-z][\w-]*>>|<[A-Za-z0-9][\w-]*>)(?=[\s}\]";]|$)`,
    },

    // `%W`, `%x`, `%K`, `%%`... replaced by Tk before a bind script runs.
    'bind-percent': {
      name: 'constant.character.format.placeholder.bind.tk',
      match: r`%[A-Za-z#%]`,
    },

    // bind tag event script: percent substitutions are injected into the whole command.
    'bind-command': {
      name: 'meta.bind.tk',
      begin: r`${LEAD}${CMD_START}(bind)(?=[ \t])`,
      beginCaptures: { 1: { name: 'support.function.tk' } },
      end: CMD_STOP,
      patterns: [{ include: '#tk-event' }, { include: '#arguments' }],
    },

    // Tk widget paths: `.`, `.top`, `.top.f.b1`
    'widget-path': {
      patterns: [
        {
          name: 'entity.name.tag.widget.tk',
          match: r`(?<![\w.$:\\])\.[A-Za-z_][\w-]*(?:\.[\w-]+)*`,
        },
        {
          name: 'entity.name.tag.widget.tk',
          match: r`(?<=[\s{"])\.(?=[\s}\]";]|$)`,
        },
      ],
    },

    option: {
      name: 'variable.parameter.option.tcl',
      match: r`(?<=[\s{\["])-[A-Za-z][\w-]*`,
    },

    // -----------------------------------------------------------------------
    // Embedded SQL (SQLite Tcl interface)
    //
    //   db eval {SELECT ...}            mDb onecolumn {...}
    //   $mDb eval {SELECT ...}          $::app::db exists "SELECT ... $x"
    //   db eval -withoutnulls {...}     set sql {SELECT ...}
    //
    // The body is SQL only for handles whose name contains `db` (any case,
    // with or without `$`, optionally namespaced: `$::app::db`). Every other
    // handle (`$c eval {...}`, `$interp eval`) is Tcl code.
    // -----------------------------------------------------------------------
    'sqlite-call-braced': {
      name: 'meta.sqlite-call.tcl',
      begin: sqliteCallBegin(r`\{`),
      beginCaptures: sqliteCallCaptures('punctuation.section.embedded.begin.tcl'),
      end: r`\}`,
      endCaptures: { 0: { name: 'punctuation.section.embedded.end.tcl' } },
      contentName: 'meta.embedded.block.sql',
      patterns: [{ include: '#sql-braced' }],
    },

    'sqlite-call-quoted': {
      name: 'meta.sqlite-call.tcl',
      begin: sqliteCallBegin('"'),
      beginCaptures: sqliteCallCaptures('punctuation.definition.string.begin.tcl'),
      end: '"',
      endCaptures: { 0: { name: 'punctuation.definition.string.end.tcl' } },
      contentName: 'meta.embedded.block.sql',
      patterns: [{ include: '#sql-quoted' }],
    },

    'sql-assignment-braced': {
      begin: r`${LEAD}${CMD_START}(set)[ \t]+(${NAME})[ \t]+(\{)(?=[ \t]*(?i:${SQL_START})\b)`,
      beginCaptures: {
        1: { name: BUILTIN },
        2: { name: VAR },
        3: { name: 'punctuation.section.embedded.begin.tcl' },
      },
      end: r`\}`,
      endCaptures: { 0: { name: 'punctuation.section.embedded.end.tcl' } },
      contentName: 'meta.embedded.block.sql',
      patterns: [{ include: '#sql-braced' }],
    },

    'sql-assignment-quoted': {
      begin: r`${LEAD}${CMD_START}(set)[ \t]+(${NAME})[ \t]+(")(?=[ \t]*(?i:${SQL_START})\b)`,
      beginCaptures: {
        1: { name: BUILTIN },
        2: { name: VAR },
        3: { name: 'punctuation.definition.string.begin.tcl' },
      },
      end: '"',
      endCaptures: { 0: { name: 'punctuation.definition.string.end.tcl' } },
      contentName: 'meta.embedded.block.sql',
      patterns: [{ include: '#sql-quoted' }],
    },

    // `set sql {` / `set query "` at the end of a line: a multi-line query.
    'sql-assignment-multiline': {
      patterns: [
        {
          begin: r`${LEAD}${CMD_START}(set)[ \t]+(${SQL_VAR_NAME})[ \t]+(\{)(?=[ \t]*$)`,
          beginCaptures: {
            1: { name: BUILTIN },
            2: { name: VAR },
            3: { name: 'punctuation.section.embedded.begin.tcl' },
          },
          end: r`\}`,
          endCaptures: { 0: { name: 'punctuation.section.embedded.end.tcl' } },
          contentName: 'meta.embedded.block.sql',
          patterns: [{ include: '#sql-braced' }],
        },
        {
          begin: r`${LEAD}${CMD_START}(set)[ \t]+(${SQL_VAR_NAME})[ \t]+(")(?=[ \t]*\\?$)`,
          beginCaptures: {
            1: { name: BUILTIN },
            2: { name: VAR },
            3: { name: 'punctuation.definition.string.begin.tcl' },
          },
          end: '"',
          endCaptures: { 0: { name: 'punctuation.definition.string.end.tcl' } },
          contentName: 'meta.embedded.block.sql',
          patterns: [{ include: '#sql-quoted' }],
        },
      ],
    },

    // `sqlite3 db file.db`, `db transaction {...}`, `db close`, ...
    'sqlite-command': {
      patterns: [
        {
          match: r`${CMD_POS}(sqlite3)[ \t]+(${NAME})`,
          captures: {
            1: { name: 'support.function.sqlite.tcl' },
            2: { name: 'entity.name.function.sqlite-handle.tcl' },
          },
        },
        {
          match: r`${CMD_POS}(?:(${DB_HANDLE})|(\$)(${DB_HANDLE}))[ \t]+(${SQLITE_METHODS})${CMD_END}`,
          captures: {
            1: { name: 'entity.name.function.sqlite-handle.tcl' },
            2: { name: DOLLAR },
            3: { name: 'variable.sqlite-handle.tcl' },
            4: { name: 'support.function.sqlite.tcl' },
          },
        },
      ],
    },

    // Inside {...}: Tcl does no substitution, SQLite binds $var / :var / @var.
    'sql-braced': {
      patterns: [
        { name: 'comment.line.double-dash.sql', match: r`--[^\n}]*` },
        { include: '#sql-comment' },
        {
          name: 'string.quoted.single.sql',
          begin: "'",
          end: "'(?!')",
          patterns: [{ name: 'constant.character.escape.sql', match: "''" }],
        },
        {
          name: 'string.quoted.double.sql',
          begin: '"',
          end: '"(?!")',
          patterns: [{ name: 'constant.character.escape.sql', match: '""' }],
        },
        { include: '#sql-bind-parameter' },
        {
          // nested braces keep the body balanced
          begin: r`\{`,
          end: r`\}`,
          patterns: [{ include: '#sql-braced' }],
        },
        { include: '#sql-common' },
      ],
    },

    // Inside "...": Tcl substitutes $var, [cmd] and \escapes before SQLite.
    'sql-quoted': {
      patterns: [
        { include: '#line-continuation' },
        { include: '#escape' },
        { include: '#sql-comment' },
        {
          name: 'string.quoted.single.sql',
          begin: "'",
          end: r`'(?!')|(?=")`,
          patterns: [
            { name: 'constant.character.escape.sql', match: "''" },
            { include: '#escape' },
            { include: '#variable' },
            { include: '#command-substitution' },
          ],
        },
        { include: '#variable' },
        { include: '#command-substitution' },
        { include: '#sql-bind-parameter' },
        { include: '#sql-common' },
      ],
    },

    'sql-comment': {
      patterns: [
        {
          // in "...", stop at the closing quote but not at an escaped \"
          name: 'comment.line.double-dash.sql',
          match: r`--(?:\\.|[^"\\\n}])*`,
        },
        {
          name: 'comment.block.sql',
          begin: r`/\*`,
          end: r`\*/`,
        },
      ],
    },

    'sql-bind-parameter': {
      patterns: [
        {
          // $name, $ns::name, $arr(idx) -- bound by the SQLite Tcl interface
          match: r`(\$)(${NAME}(?:\([^)\s]*\))?)`,
          captures: {
            1: { name: DOLLAR },
            2: { name: VAR },
          },
        },
        {
          match: r`([:@])([A-Za-z_][A-Za-z0-9_]*(?:::[A-Za-z0-9_]+)*)`,
          captures: {
            1: { name: 'punctuation.definition.variable.sql' },
            2: { name: 'variable.parameter.bind.sql' },
          },
        },
        {
          name: 'variable.parameter.bind.sql',
          match: r`\?\d*`,
        },
      ],
    },

    'sql-common': {
      patterns: [
        {
          name: 'string.quoted.other.backtick.sql',
          match: '`[^`]*`',
        },
        {
          match: r`(?i)\b(${SQL_FUNCTIONS})\s*(?=\()`,
          captures: { 1: { name: 'support.function.sql' } },
        },
        { name: 'constant.language.sql', match: r`(?i)\b(?:${SQL_CONSTANTS})\b` },
        { name: 'storage.type.sql', match: r`(?i)\b(?:${SQL_TYPES})\b` },
        { name: 'keyword.operator.wordlike.sql', match: r`(?i)\b(?:${SQL_OPERATOR_WORDS})\b` },
        { name: 'keyword.other.sql', match: r`(?i)\b(?:${SQL_KEYWORDS})\b` },
        { name: 'constant.numeric.sql', match: r`\b(?:0[xX][0-9A-Fa-f]+|\d+(?:\.\d*)?(?:[eE][-+]?\d+)?)\b` },
        { name: 'keyword.operator.expression.sql', match: r`\|\||<<|>>|<=|>=|==|!=|<>|->>|->|[-+*/%<>=&|~]` },
        { name: 'punctuation.terminator.statement.sql', match: ';' },
        { name: 'punctuation.separator.sql', match: ',' },
      ],
    },
  },
};

function sqliteCallBegin(opener) {
  const handle = r`${LEAD}(?:${CMD_START}(${DB_HANDLE})|(\$)(${DB_HANDLE}))`;
  const options = r`((?:-[A-Za-z]\w*[ \t]+)*)`;
  return r`${handle}[ \t]+(${SQLITE_SQL_METHODS})[ \t]+${options}(${opener})`;
}

function sqliteCallCaptures(openerScope) {
  return {
    1: { name: 'entity.name.function.sqlite-handle.tcl' },
    2: { name: DOLLAR },
    3: { name: 'variable.sqlite-handle.tcl' },
    4: { name: 'support.function.sqlite.tcl' },
    5: { name: 'variable.parameter.option.tcl' },
    6: { name: openerScope },
  };
}

// ---------------------------------------------------------------------------
const out = path.join(__dirname, '..', 'syntaxes', 'tcl.tmLanguage.json');
const json = JSON.stringify(grammar, null, 2) + '\n';

if (process.argv.includes('--check')) {
  const current = fs.existsSync(out) ? fs.readFileSync(out, 'utf8').replace(/\r\n/g, '\n') : '';
  if (current !== json) {
    console.error('syntaxes/tcl.tmLanguage.json is out of date: run `npm run build:grammar`.');
    process.exit(1);
  }
  console.log('Grammar is up to date.');
} else {
  fs.writeFileSync(out, json);
  console.log(`Wrote ${path.relative(process.cwd(), out)}`);
}
