# Built-in commands known to the language server: signatures for hover and
# completion, and argument counts for diagnostics (min max, -1 = no limit,
# "-" = not checked). The list of Tcl commands is completed at start-up from
# a real interpreter (see ::tcllsp::LoadRuntimeCommands).

namespace eval ::tcllsp {
    # name -> {min max synopsis group}
    variable builtin
    array set builtin {}
    # ensemble -> subcommands
    variable subcommands
    array set subcommands {}
}

proc ::tcllsp::DefineBuiltins {group table} {
    variable builtin
    foreach line [split $table \n] {
        set line [string trim $line]
        if {$line eq "" || [string index $line 0] eq "#"} {
            continue
        }
        regexp {^(\S+)\s+(\S+)\s+(\S+)\s+(.*)$} $line -> name min max synopsis
        set builtin($name) [list $min $max $synopsis $group]
    }
}

::tcllsp::DefineBuiltins tcl {
    after       1 -1 after ms ?script ...? | after cancel id | after idle script ...
    append      1 -1 append varName ?value ...?
    apply       1 -1 apply func ?arg ...?
    array       2 -1 array option arrayName ?arg ...?
    binary      1 -1 binary option ?arg ...?
    break       0 0  break
    catch       1 3  catch script ?resultVarName? ?optionsVarName?
    cd          0 1  cd ?dirName?
    chan        1 -1 chan option ?arg ...?
    clock       1 -1 clock option ?arg ...?
    close       1 2  close channelId ?r(ead)|w(rite)?
    concat      0 -1 concat ?arg ...?
    continue    0 0  continue
    coroutine   2 -1 coroutine name command ?arg ...?
    dict        1 -1 dict option ?arg ...?
    encoding    1 -1 encoding option ?arg ...?
    eof         1 1  eof channelId
    error       1 3  error message ?info? ?code?
    eval        1 -1 eval arg ?arg ...?
    exec        1 -1 exec ?-ignorestderr? ?-keepnewline? ?--? arg ?arg ...?
    exit        0 1  exit ?returnCode?
    expr        1 -1 expr arg ?arg ...?
    fblocked    1 1  fblocked channelId
    fconfigure  1 -1 fconfigure channelId ?-option value ...?
    fcopy       2 -1 fcopy inchan outchan ?-size size? ?-command callback?
    file        1 -1 file option name ?arg ...?
    fileevent   2 3  fileevent channelId readable|writable ?script?
    flush       1 1  flush channelId
    for         4 4  for start test next body
    foreach     3 -1 foreach varList list ?varList list ...? body
    format      1 -1 format formatString ?arg ...?
    gets        1 2  gets channelId ?varName?
    glob        - -  glob ?-option ...? ?--? pattern ?pattern ...?
    global      0 -1 global ?varName ...?
    if          2 -1 if expr1 ?then? body1 ?elseif expr2 ?then? body2 ...? ?else? ?bodyN?
    incr        1 2  incr varName ?increment?
    info        1 -1 info option ?arg ...?
    interp      1 -1 interp subcommand ?arg ...?
    join        1 2  join list ?joinString?
    lappend     1 -1 lappend varName ?value ...?
    lassign     1 -1 lassign list ?varName ...?
    lindex      1 -1 lindex list ?index ...?
    linsert     2 -1 linsert list index ?element ...?
    list        0 -1 list ?arg ...?
    llength     1 1  llength list
    lmap        3 -1 lmap varList list ?varList list ...? body
    load        1 -1 load ?-global? ?-lazy? ?--? fileName ?prefix? ?interp?
    lrange      3 3  lrange list first last
    lrepeat     1 -1 lrepeat count ?element ...?
    lreplace    3 -1 lreplace list first last ?element ...?
    lreverse    1 1  lreverse list
    lsearch     2 -1 lsearch ?-option ...? list pattern
    lset        2 -1 lset varName ?index ...? newValue
    lsort       1 -1 lsort ?-option ...? list
    namespace   1 -1 namespace subcommand ?arg ...?
    open        1 3  open fileName ?access? ?permissions?
    package     1 -1 package option ?arg ...?
    parray      1 2  parray arrayName ?pattern?
    pid         0 1  pid ?fileId?
    proc        3 3  proc name args body
    puts        1 3  puts ?-nonewline? ?channelId? string
    pwd         0 0  pwd
    read        1 2  read ?-nonewline? channelId | read channelId numChars
    regexp      2 -1 regexp ?-option ...? exp string ?matchVar? ?subMatchVar ...?
    regsub      3 -1 regsub ?-option ...? exp string subSpec ?varName?
    rename      2 2  rename oldName newName
    return      0 -1 return ?-code code? ?-level level? ?-option value ...? ?result?
    scan        2 -1 scan string format ?varName ...?
    seek        2 3  seek channelId offset ?origin?
    set         1 2  set varName ?value?
    socket      2 -1 socket ?-option ...? host port | socket -server command ?-option ...? port
    source      1 3  source ?-encoding name? fileName
    split       1 2  split string ?splitChars?
    string      1 -1 string option arg ?arg ...?
    subst       1 -1 subst ?-nobackslashes? ?-nocommands? ?-novariables? string
    switch      2 -1 switch ?-option ...? ?--? string {pattern body ?pattern body ...?}
    tailcall    1 -1 tailcall command ?arg ...?
    tell        1 1  tell channelId
    throw       2 2  throw type message
    time        1 2  time script ?count?
    trace       1 -1 trace option ?arg ...?
    try         1 -1 try body ?on code variableList script ...? ?trap pattern variableList script ...? ?finally script?
    unknown     - -  unknown cmdName ?arg ...?
    unload      1 -1 unload ?-nocomplain? ?-keeplibrary? ?--? fileName ?prefix? ?interp?
    unset       0 -1 unset ?-nocomplain? ?--? ?name ...?
    update      0 1  update ?idletasks?
    uplevel     1 -1 uplevel ?level? arg ?arg ...?
    upvar       2 -1 upvar ?level? otherVar myVar ?otherVar myVar ...?
    variable    1 -1 variable name ?value? ?name value ...?
    vwait       1 1  vwait varName
    while       2 2  while test body
    yield       0 1  yield ?value?
    yieldto     1 -1 yieldto command ?arg ...?
    zlib        1 -1 zlib subcommand ?arg ...?
    tcl_endOfWord     2 2 tcl_endOfWord str start
    tcl_startOfNextWord 2 2 tcl_startOfNextWord str start
    tcl_wordBreakAfter  2 2 tcl_wordBreakAfter str start
    tcl_wordBreakBefore 2 2 tcl_wordBreakBefore str start
    oo::class   1 -1 oo::class create name ?definitionScript?
    oo::define  2 -1 oo::define class defScript | oo::define class subcommand ?arg ...?
    oo::objdefine 2 -1 oo::objdefine object defScript
    oo::object  1 -1 oo::object create|new ?arg ...?
    oo::copy    1 2  oo::copy sourceObject ?targetObject?
    oo::abstract 1 -1 oo::abstract create|new ?arg ...?
    oo::singleton 1 -1 oo::singleton create|new ?arg ...?
    oo::configurable 1 -1 oo::configurable create|new ?arg ...?
    classvariable 1 -1 classvariable name ?name ...?
    link        1 -1 link methodName ?methodName ...?
    callback    1 -1 callback methodName ?arg ...?
    mymethod    1 -1 mymethod methodName ?arg ...?
    my          1 -1 my methodName ?arg ...?
    self        0 -1 self ?subcommand?
    next        0 -1 next ?arg ...?
    nextto      1 -1 nextto class ?arg ...?
    msgcat::mc  1 -1 msgcat::mc src-string ?arg ...?
    sqlite3     1 -1 sqlite3 dbcmd ?filename? ?-option value ...?
    registry    1 -1 registry ?-32bit|-64bit? option keyName ?arg ...?
    dde         1 -1 dde ?-async? ?-binary? command ?arg ...?
}

::tcllsp::DefineBuiltins tk {
    bell        0 -1 bell ?-displayof window? ?-nice?
    bind        1 3  bind tag ?sequence? ?+??script??
    bindtags    1 2  bindtags window ?tagList?
    button      1 -1 button pathName ?-option value ...?
    canvas      1 -1 canvas pathName ?-option value ...?
    checkbutton 1 -1 checkbutton pathName ?-option value ...?
    clipboard   1 -1 clipboard option ?arg ...?
    console     1 -1 console subcommand ?arg ...?
    destroy     0 -1 destroy ?window ...?
    entry       1 -1 entry pathName ?-option value ...?
    event       1 -1 event option ?arg ...?
    focus       0 -1 focus ?-option? ?window?
    font        1 -1 font option ?arg ...?
    frame       1 -1 frame pathName ?-option value ...?
    grab        1 -1 grab ?-global? window | grab option ?arg ...?
    grid        1 -1 grid option arg ?arg ...?
    image       1 -1 image option ?arg ...?
    label       1 -1 label pathName ?-option value ...?
    labelframe  1 -1 labelframe pathName ?-option value ...?
    listbox     1 -1 listbox pathName ?-option value ...?
    lower       1 2  lower window ?belowThis?
    menu        1 -1 menu pathName ?-option value ...?
    menubutton  1 -1 menubutton pathName ?-option value ...?
    message     1 -1 message pathName ?-option value ...?
    option      1 -1 option add|clear|get|readfile ?arg ...?
    pack        1 -1 pack ?option? slave ?slave ...? ?-option value ...?
    panedwindow 1 -1 panedwindow pathName ?-option value ...?
    place       1 -1 place window ?-option value ...?
    radiobutton 1 -1 radiobutton pathName ?-option value ...?
    raise       1 2  raise window ?aboveThis?
    scale       1 -1 scale pathName ?-option value ...?
    scrollbar   1 -1 scrollbar pathName ?-option value ...?
    selection   1 -1 selection option ?arg ...?
    send        2 -1 send ?-option ...? app cmd ?arg ...?
    spinbox     1 -1 spinbox pathName ?-option value ...?
    text        1 -1 text pathName ?-option value ...?
    tk          1 -1 tk option ?arg ...?
    tk_bisque   0 0  tk_bisque
    tk_chooseColor 0 -1 tk_chooseColor ?-option value ...?
    tk_chooseDirectory 0 -1 tk_chooseDirectory ?-option value ...?
    tk_dialog   5 -1 tk_dialog window title text bitmap default string ?string ...?
    tk_focusFollowsMouse 0 0 tk_focusFollowsMouse
    tk_focusNext 1 1 tk_focusNext window
    tk_focusPrev 1 1 tk_focusPrev window
    tk_getOpenFile 0 -1 tk_getOpenFile ?-option value ...?
    tk_getSaveFile 0 -1 tk_getSaveFile ?-option value ...?
    tk_menuSetFocus 1 1 tk_menuSetFocus menu
    tk_messageBox 0 -1 tk_messageBox ?-option value ...?
    tk_optionMenu 3 -1 tk_optionMenu pathName varName value ?value ...?
    tk_popup    3 4  tk_popup menu x y ?entry?
    tk_setPalette 1 -1 tk_setPalette background | tk_setPalette name value ?name value ...?
    tk_textCopy 1 1  tk_textCopy window
    tk_textCut  1 1  tk_textCut window
    tk_textPaste 1 1 tk_textPaste window
    tkwait      2 2  tkwait variable|visibility|window name
    toplevel    1 -1 toplevel pathName ?-option value ...?
    winfo       1 -1 winfo option ?arg ...?
    wm          2 -1 wm option window ?arg ...?
    ttk::button      1 -1 ttk::button pathName ?-option value ...?
    ttk::checkbutton 1 -1 ttk::checkbutton pathName ?-option value ...?
    ttk::combobox    1 -1 ttk::combobox pathName ?-option value ...?
    ttk::entry       1 -1 ttk::entry pathName ?-option value ...?
    ttk::frame       1 -1 ttk::frame pathName ?-option value ...?
    ttk::label       1 -1 ttk::label pathName ?-option value ...?
    ttk::labelframe  1 -1 ttk::labelframe pathName ?-option value ...?
    ttk::menubutton  1 -1 ttk::menubutton pathName ?-option value ...?
    ttk::notebook    1 -1 ttk::notebook pathName ?-option value ...?
    ttk::panedwindow 1 -1 ttk::panedwindow pathName ?-option value ...?
    ttk::progressbar 1 -1 ttk::progressbar pathName ?-option value ...?
    ttk::radiobutton 1 -1 ttk::radiobutton pathName ?-option value ...?
    ttk::scale       1 -1 ttk::scale pathName ?-option value ...?
    ttk::scrollbar   1 -1 ttk::scrollbar pathName ?-option value ...?
    ttk::separator   1 -1 ttk::separator pathName ?-option value ...?
    ttk::sizegrip    1 -1 ttk::sizegrip pathName ?-option value ...?
    ttk::spinbox     1 -1 ttk::spinbox pathName ?-option value ...?
    ttk::treeview    1 -1 ttk::treeview pathName ?-option value ...?
    ttk::style       1 -1 ttk::style option ?arg ...?
    ttk::setTheme    1 1  ttk::setTheme themeName
    ttk::themes      0 -1 ttk::themes ?pattern?
}

::tcllsp::DefineBuiltins tdom {
    dom         1 -1 dom subcommand ?arg ...?
    domDoc      2 -1 domDoc docToken method ?arg ...?
    domNode     2 -1 domNode nodeToken method ?arg ...?
    tdom        1 -1 tdom parserName ?option value ...?
    expat       0 -1 expat ?parserName? ?-option value ...?
}

# Subcommands of commands that are not ensembles (or not loaded in tclsh).
array set ::tcllsp::subcommands {
    after   {cancel idle info}
    package {forget ifneeded names prefer present provide require unknown vcompare versions vsatisfies}
    interp  {alias aliases bgerror cancel children create debug delete eval exists expose hidden hide invokehidden issafe limit marktrusted recursionlimit share slaves target transfer}
    trace   {add info remove variable vdelete vinfo}
    oo::class {create new}
    oo::object {create new}
    self    {call caller class filter method namespace next object target}
    wm      {aspect attributes client colormapwindows command deiconify focusmodel forget frame geometry grid group iconbitmap iconify iconmask iconname iconphoto iconposition iconwindow manage maxsize minsize overrideredirect positionfrom protocol resizable sizefrom stackorder state title transient withdraw}
    winfo   {atom atomname cells children class colormapfull containing depth exists fpixels geometry height id interps ismapped manager name parent pathname pixels pointerx pointerxy pointery reqheight reqwidth rgb rootx rooty screen screencells screendepth screenheight screenmmheight screenmmwidth screenvisual screenwidth server toplevel viewable visual visualid visualsavailable vrootheight vrootwidth vrootx vrooty width x y}
    pack    {configure forget info propagate slaves content}
    grid    {anchor bbox columnconfigure configure forget info location propagate rowconfigure remove size slaves content}
    place   {configure forget info slaves content}
    image   {create delete height inuse names type types width}
    font    {actual configure create delete families measure metrics names}
    event   {add delete generate info}
    tk      {appname busy caret fontchooser inactive scaling sysnotify systray useinputmethods windowingsystem}
    clipboard {append clear get}
    selection {clear get handle own}
    ttk::style {configure element layout lookup map theme}
    dom     {attachDocument clearString createDocument createDocumentNS createDocumentNode createNodeCmd detachDocument featureinfo fromScriptContext isBMPCharData isCDATA isCharData isComment isHTML5CustomName isName isNCName isPIName isPIValue isQName parse setNameCheck setObjectCommands setResultEncoding setStoreLineColumn setTextCheck}
}

# ------------------------------------------------------------ Signature base
# Sub-commands, options and enumerated values of the Tcl/Tk 8.6 commands, used by
# completion and signature help (docs/specs/completion.md section 7) and by hover.

namespace eval ::tcllsp {
    variable subsig     ;# cmd -> dict sub -> synopsis (the words after "cmd sub")
    variable optdb      ;# set -> dict option -> "" (flag) | * (value) | {enum values}
    variable widget     ;# class -> {sets methods}
    variable optmode    ;# cmd -> {leading|trailing fixed}
    variable enumdb     ;# option -> enumerated values
    array set subsig {}
    array set optdb {}
    array set widget {}
    array set optmode {}
    array set enumdb {}
}

proc ::tcllsp::DefineSubs {cmd table} {
    variable subsig
    foreach line [split $table \n] {
        set line [string trim $line]
        if {$line ne ""} {
            regexp {^(\S+)\s*(.*)$} $line -> sub syn
            dict set subsig($cmd) $sub $syn
        }
    }
}

# Lines: "flags -a -b", "values -c -d", "enum -opt v1 v2 ...".
proc ::tcllsp::DefineOptions {set table} {
    variable optdb
    if {![info exists optdb($set)]} {
        set optdb($set) {}
    }
    foreach line [split $table \n] {
        set line [string trim $line]
        if {$line eq ""} {
            continue
        }
        set kind [lindex $line 0]
        set rest [lrange $line 1 end]
        switch -- $kind {
            flags {foreach o $rest {dict set optdb($set) $o {}}}
            values {foreach o $rest {dict set optdb($set) $o *}}
            enum {dict set optdb($set) [lindex $rest 0] [lrange $rest 1 end]}
        }
    }
}

proc ::tcllsp::DefineWidget {cls sets methods} {
    variable widget
    set widget($cls) [list $sets $methods]
}

proc ::tcllsp::DefineOptionMode {cmds mode fixed} {
    variable optmode
    foreach c $cmds {
        set optmode($c) [list $mode $fixed]
    }
}

::tcllsp::DefineSubs string {
    cat         ?string1? ?string2 ...?
    compare     ?-nocase? ?-length int? string1 string2
    equal       ?-nocase? ?-length int? string1 string2
    first       needleString haystackString ?startIndex?
    index       string charIndex
    is          class ?-strict? ?-failindex varname? string
    last        needleString haystackString ?lastIndex?
    length      string
    map         ?-nocase? mapping string
    match       ?-nocase? pattern string
    range       string first last
    repeat      string count
    replace     string first last ?newstring?
    reverse     string
    tolower     string ?first? ?last?
    totitle     string ?first? ?last?
    toupper     string ?first? ?last?
    trim        string ?chars?
    trimleft    string ?chars?
    trimright   string ?chars?
    wordend     string charIndex
    wordstart   string charIndex
}
::tcllsp::DefineSubs dict {
    append      dictionaryVariable key ?string ...?
    create      ?key value ...?
    exists      dictionaryValue key ?key ...?
    filter      dictionaryValue filterType arg ?arg ...?
    for         {keyVar valueVar} dictionaryValue body
    get         dictionaryValue ?key ...?
    getdef      dictionaryValue ?key ...? key default
    getwithdefault dictionaryValue ?key ...? key default
    incr        dictionaryVariable key ?increment?
    info        dictionaryValue
    keys        dictionaryValue ?globPattern?
    lappend     dictionaryVariable key ?value ...?
    map         {keyVar valueVar} dictionaryValue body
    merge       ?dictionaryValue ...?
    remove      dictionaryValue ?key ...?
    replace     dictionaryValue ?key value ...?
    set         dictionaryVariable key ?key ...? value
    size        dictionaryValue
    unset       dictionaryVariable key ?key ...?
    update      dictionaryVariable key varName ?key varName ...? body
    values      dictionaryValue ?globPattern?
    with        dictionaryVariable ?key ...? body
}
::tcllsp::DefineSubs info {
    args        procname
    body        procname
    class       subcommand class ?arg ...?
    cmdcount    {}
    commands    ?pattern?
    complete    command
    coroutine   {}
    default     procname arg varname
    errorstack  ?interp?
    exists      varName
    frame       ?number?
    functions   ?pattern?
    globals     ?pattern?
    hostname    {}
    level       ?number?
    library     {}
    loaded      ?interp?
    locals      ?pattern?
    nameofexecutable {}
    object      subcommand object ?arg ...?
    patchlevel  {}
    procs       ?pattern?
    script      ?filename?
    sharedlibextension {}
    tclversion  {}
    vars        ?pattern?
}
::tcllsp::DefineSubs file {
    atime       name ?time?
    attributes  name ?option? ?value ...?
    channels    ?pattern?
    copy        ?-force? ?--? source ?source ...? target
    delete      ?-force? ?--? ?pathname ...?
    dirname     name
    executable  name
    exists      name
    extension   name
    isdirectory name
    isfile      name
    join        name ?name ...?
    link        ?-linktype? linkName ?target?
    lstat       name varName
    mkdir       ?dir ...?
    mtime       name ?time?
    nativename  name
    normalize   name
    owned       name
    pathtype    name
    readable    name
    readlink    name
    rename      ?-force? ?--? source target
    rootname    name
    separator   ?name?
    size        name
    split       name
    stat        name varName
    system      name
    tail        name
    tempdir     ?template?
    tempfile    ?nameVar? ?template?
    type        name
    volumes     {}
    writable    name
}
::tcllsp::DefineSubs array {
    anymore     arrayName searchId
    donesearch  arrayName searchId
    exists      arrayName
    get         arrayName ?pattern?
    names       arrayName ?mode? ?pattern?
    nextelement arrayName searchId
    set         arrayName list
    size        arrayName
    startsearch arrayName
    statistics  arrayName
    unset       arrayName ?pattern?
}
::tcllsp::DefineSubs namespace {
    children    ?namespace? ?pattern?
    code        script
    current     {}
    delete      ?namespace ...?
    ensemble    subcommand ?arg ...?
    eval        namespace arg ?arg ...?
    exists      namespace
    export      ?-clear? ?pattern ...?
    forget      ?pattern ...?
    import      ?-force? ?pattern ...?
    inscope     namespace script ?arg ...?
    origin      command
    parent      ?namespace?
    path        ?namespaceList?
    qualifiers  string
    tail        string
    unknown     ?script?
    upvar       namespace ?otherVar myVar ...?
    which       ?-command? ?-variable? name
}
::tcllsp::DefineSubs chan {
    blocked     channelId
    close       channelId ?direction?
    configure   channelId ?optionName? ?value? ?optionName value ...?
    copy        inputChan outputChan ?-size size? ?-command callback?
    create      mode cmdPrefix
    eof         channelId
    event       channelId event ?script?
    flush       channelId
    gets        channelId ?varName?
    names       ?pattern?
    pending     mode channelId
    pipe        {}
    pop         channelId
    postevent   channelId eventSpec
    push        channelId cmdPrefix
    puts        ?-nonewline? ?channelId? string
    read        ?-nonewline? channelId | read channelId numChars
    seek        channelId offset ?origin?
    tell        channelId
    truncate    channelId ?length?
}
::tcllsp::DefineSubs clock {
    add         timeVal ?count unit ...? ?-option value ...?
    clicks      ?-milliseconds|-microseconds?
    format      timeVal ?-format format? ?-timezone zone? ?-locale locale?
    microseconds {}
    milliseconds {}
    scan        inputString ?-format format? ?-base seconds? ?-timezone zone? ?-locale locale?
    seconds     {}
}
::tcllsp::DefineSubs binary {
    decode      format ?-option value ...? data
    encode      format ?-option value ...? data
    format      formatString ?arg ...?
    scan        string formatString ?varName ...?
}
::tcllsp::DefineSubs encoding {
    convertfrom ?encoding? data
    convertto   ?encoding? string
    dirs        ?directoryList?
    names       {}
    system      ?encoding?
}
::tcllsp::DefineSubs package {
    forget      ?package ...?
    ifneeded    package version ?script?
    names       {}
    prefer      ?latest|stable?
    present     ?-exact? package ?requirement ...?
    provide     package ?version?
    require     ?-exact? package ?requirement ...?
    unknown     ?command?
    vcompare    version1 version2
    versions    package
    vsatisfies  version requirement ...
}
::tcllsp::DefineSubs interp {
    alias       srcPath srcCmd ?targetPath targetCmd arg ...?
    create      ?-safe? ?--? ?path?
    delete      ?path ...?
    eval        path arg ?arg ...?
    exists      path
    invokehidden path ?-option? hiddenCmd ?arg ...?
    issafe      ?path?
    limit       path limitType ?-option value ...?
    share       srcPath channelId destPath
    transfer    srcPath channelId destPath
}
::tcllsp::DefineSubs trace {
    add         type name ops command
    info        type name
    remove      type name ops command
}
::tcllsp::DefineSubs after {
    cancel      id|script
    idle        script ?script ...?
    info        ?id?
}
::tcllsp::DefineSubs self {
    call        {}
    caller      {}
    class       {}
    filter      {}
    method      {}
    namespace   {}
    next        {}
    object      {}
    target      {}
}
::tcllsp::DefineSubs oo::class {
    create      name ?definitionScript?
    new         ?arg ...?
}
::tcllsp::DefineSubs oo::object {
    create      name ?arg ...?
    new         ?arg ...?
}
::tcllsp::DefineSubs wm {
    attributes  window ?option? ?value ...?
    deiconify   window
    geometry    window ?newGeometry?
    iconbitmap  window ?bitmap?
    iconify     window
    maxsize     window ?width height?
    minsize     window ?width height?
    overrideredirect window ?boolean?
    protocol    window ?name? ?command?
    resizable   window ?width height?
    state       window ?newstate?
    title       window ?string?
    transient   window ?master?
    withdraw    window
}
::tcllsp::DefineSubs winfo {
    children    window
    class       window
    exists      window
    geometry    window
    height      window
    ismapped    window
    parent      window
    reqheight   window
    reqwidth    window
    rootx       window
    rooty       window
    screenheight window
    screenwidth window
    toplevel    window
    width       window
    x           window
    y           window
}
::tcllsp::DefineSubs pack {
    configure   window ?window ...? ?-option value ...?
    forget      window ?window ...?
    info        window
    propagate   master ?boolean?
    slaves      master
}
::tcllsp::DefineSubs grid {
    columnconfigure master index ?-option value ...?
    configure   window ?window ...? ?-option value ...?
    forget      window ?window ...?
    info        window
    propagate   master ?boolean?
    rowconfigure master index ?-option value ...?
    slaves      master
}
::tcllsp::DefineSubs place {
    configure   window ?-option value ...?
    forget      window
    info        window
    slaves      master
}
::tcllsp::DefineSubs font {
    actual      font ?-displayof window? ?option? ?--? ?char?
    configure   fontname ?option? ?value ...?
    create      ?fontname? ?-option value ...?
    delete      fontname ?fontname ...?
    families    ?-displayof window?
    measure     font ?-displayof window? text
    metrics     font ?-displayof window? ?option?
    names       {}
}
::tcllsp::DefineSubs image {
    create      type ?name? ?-option value ...?
    delete      ?name ...?
    height      name
    names       {}
    type        name
    types       {}
    width       name
}
::tcllsp::DefineSubs ttk::style {
    configure   style ?-option? ?value ...?
    layout      style ?layoutSpec?
    lookup      style -option ?state? ?default?
    map         style ?-option {statespec value ...}?
    theme       subcommand ?arg ...?
}
::tcllsp::DefineSubs tk {
    appname     ?newName?
    scaling     ?-displayof window? ?number?
    windowingsystem {}
}

::tcllsp::DefineOptionMode {{string is}} leading 1
::tcllsp::DefineOptionMode {{string compare} {string equal} {string map} {string match}} leading 0
::tcllsp::DefineOptionMode {lsort lsearch regexp regsub switch puts glob subst exec return unset source \
    fconfigure fcopy load unload tk_messageBox tk_chooseColor tk_getOpenFile tk_getSaveFile tk_chooseDirectory} leading 0
::tcllsp::DefineOptionMode {fconfigure} leading 1

::tcllsp::DefineOptions lsort {
    flags -ascii -decreasing -dictionary -increasing -indices -integer -nocase -real -unique
    values -command -index -stride
}
::tcllsp::DefineOptions lsearch {
    flags -all -ascii -bisect -decreasing -dictionary -exact -glob -increasing -inline -integer -nocase -not -real -regexp -sorted -subindices
    values -index -start -stride
}
::tcllsp::DefineOptions regexp {
    flags -about -all -expanded -indices -inline -line -lineanchor -linestop -nocase --
    values -start
}
::tcllsp::DefineOptions regsub {
    flags -all -expanded -line -lineanchor -linestop -nocase --
    values -start
}
::tcllsp::DefineOptions switch {
    flags -exact -glob -nocase -regexp --
    values -indexvar -matchvar
}
::tcllsp::DefineOptions puts {
    flags -nonewline
}
::tcllsp::DefineOptions glob {
    flags -join -nocomplain -tails --
    values -directory -path -types
}
::tcllsp::DefineOptions subst {
    flags -nobackslashes -nocommands -novariables
}
::tcllsp::DefineOptions exec {
    flags -ignorestderr -keepnewline -- 
}
::tcllsp::DefineOptions return {
    values -errorcode -errorinfo -errorstack -level -options
    enum -code ok error return break continue
}
::tcllsp::DefineOptions unset {
    flags -nocomplain --
}
::tcllsp::DefineOptions source {
    values -encoding
}
::tcllsp::DefineOptions load {
    flags -global -lazy --
}
::tcllsp::DefineOptions unload {
    flags -nocomplain -keeplibrary --
}
::tcllsp::DefineOptions fconfigure {
    values -encoding -eofchar -mode -peername -sockname -handshake -queue -timeout -ttycontrol -xchar -closemode
    enum -blocking 0 1
    enum -buffering full line none
    enum -translation auto binary cr crlf lf
}
::tcllsp::DefineOptions fcopy {
    values -size -command
}
::tcllsp::DefineOptions {string is} {
    flags -strict
    values -failindex
}
::tcllsp::DefineOptions {string compare} {
    flags -nocase
    values -length
}
::tcllsp::DefineOptions {string equal} {
    flags -nocase
    values -length
}
::tcllsp::DefineOptions {string map} {
    flags -nocase
}
::tcllsp::DefineOptions {string match} {
    flags -nocase
}
::tcllsp::DefineOptions tk_messageBox {
    values -default -detail -message -parent -title
    enum -icon error info question warning
    enum -type abortretryignore ok okcancel retrycancel yesno yesnocancel
}
::tcllsp::DefineOptions tk_getOpenFile {
    flags -multiple
    values -defaultextension -filetypes -initialdir -initialfile -parent -title -typevariable -confirmoverwrite
}
::tcllsp::DefineOptions tk_getSaveFile {
    values -defaultextension -filetypes -initialdir -initialfile -parent -title -typevariable -confirmoverwrite
}
::tcllsp::DefineOptions tk_chooseDirectory {
    values -initialdir -mustexist -parent -title
}
::tcllsp::DefineOptions tk_chooseColor {
    values -initialcolor -parent -title
}
::tcllsp::DefineOptions pack {
    values -after -anchor -before -expand -fill -in -ipadx -ipady -padx -pady -side
}
::tcllsp::DefineOptions grid {
    values -column -columnspan -in -ipadx -ipady -padx -pady -row -rowspan -sticky
}
::tcllsp::DefineOptions place {
    values -anchor -bordermode -height -in -relheight -relwidth -relx -rely -width -x -y
}
::tcllsp::DefineOptions {grid columnconfigure} {
    values -minsize -pad -uniform -weight
}
::tcllsp::DefineOptions {grid rowconfigure} {
    values -minsize -pad -uniform -weight
}

::tcllsp::DefineOptionMode {pack grid place} trailing 1
::tcllsp::DefineOptionMode {{grid columnconfigure} {grid rowconfigure}} trailing 2

# Option values shared by the Tk widgets and the geometry managers.
array set ::tcllsp::enumdb {
    -relief      {flat groove raised ridge solid sunken}
    -side        {left right top bottom}
    -fill        {none x y both}
    -anchor      {n ne e se s sw w nw center}
    -justify     {left center right}
    -state       {normal active disabled readonly}
    -orient      {horizontal vertical}
    -compound    {none bottom top left right center}
    -wrap        {none char word}
    -selectmode  {single browse multiple extended}
    -default     {normal active disabled}
    -validate    {none focus focusin focusout key all}
    -mode        {determinate indeterminate}
    -labelanchor {nw n ne en e es se s sw ws w wn}
    -bordermode  {inside outside ignore}
    -activestyle {dotbox none underline}
    -direction   {above below left right flush}
    -overrelief  {flat groove raised ridge solid sunken}
    -expand      {0 1}
    -tearoff     {0 1}
    -undo        {0 1}
    -show        {tree headings tree\ headings}
}

::tcllsp::DefineOptions wbase {
    values -background -bg -borderwidth -bd -cursor -highlightbackground -highlightcolor -highlightthickness -relief -takefocus
}
::tcllsp::DefineOptions wtext {
    values -activebackground -activeforeground -anchor -bitmap -compound -disabledforeground -font -foreground -fg -height
    values -image -justify -padx -pady -state -text -textvariable -underline -width -wraplength
}
::tcllsp::DefineOptions wbutton {
    values -command -default -overrelief -repeatdelay -repeatinterval
}
::tcllsp::DefineOptions wcheck {
    values -indicatoron -offrelief -offvalue -onvalue -selectcolor -selectimage -tristateimage -tristatevalue -variable -value
}
::tcllsp::DefineOptions wentry {
    values -exportselection -font -foreground -fg -insertbackground -insertborderwidth -insertofftime -insertontime -insertwidth
    values -invalidcommand -justify -readonlybackground -selectbackground -selectborderwidth -selectforeground -show -state
    values -textvariable -validate -validatecommand -width -xscrollcommand
}
::tcllsp::DefineOptions wspin {
    values -buttonbackground -buttoncursor -command -format -from -increment -to -values -wrap
}
::tcllsp::DefineOptions wframe {
    values -class -colormap -container -height -padx -pady -visual -width
}
::tcllsp::DefineOptions wlabelframe {
    values -font -foreground -fg -labelanchor -labelwidget -text
}
::tcllsp::DefineOptions wlist {
    values -activestyle -exportselection -font -foreground -fg -height -listvariable -selectbackground -selectborderwidth
    values -selectforeground -selectmode -setgrid -state -width -xscrollcommand -yscrollcommand
}
::tcllsp::DefineOptions wtextw {
    values -autoseparators -blockcursor -endline -exportselection -font -foreground -fg -height -inactiveselectbackground
    values -insertbackground -insertwidth -maxundo -padx -pady -selectbackground -selectforeground -spacing1 -spacing2
    values -spacing3 -startline -state -tabs -tabstyle -undo -width -wrap -xscrollcommand -yscrollcommand
}
::tcllsp::DefineOptions wcanvas {
    values -closeenough -confine -height -insertbackground -scrollregion -selectbackground -selectforeground -state
    values -width -xscrollcommand -xscrollincrement -yscrollcommand -yscrollincrement
}
::tcllsp::DefineOptions wscroll {
    values -activerelief -command -elementborderwidth -jump -orient -repeatdelay -repeatinterval -width
}
::tcllsp::DefineOptions wscale {
    values -bigincrement -command -digits -font -foreground -fg -from -label -length -orient -resolution -showvalue
    values -sliderlength -state -tickinterval -to -variable -width
}
::tcllsp::DefineOptions wmenu {
    values -activebackground -activeforeground -activeborderwidth -disabledforeground -font -foreground -fg -postcommand
    values -selectcolor -tearoff -tearoffcommand -title -type
}
::tcllsp::DefineOptions wmenubutton {
    values -direction -indicatoron -menu
}
::tcllsp::DefineOptions wmessage {
    values -anchor -aspect -font -foreground -fg -justify -padx -pady -text -textvariable -width
}
::tcllsp::DefineOptions wpaned {
    values -handlepad -handlesize -height -opaque -orient -proxybackground -sashcursor -sashpad -sashrelief -sashwidth -showhandle -width
}
::tcllsp::DefineOptions wtoplevel {
    values -menu -screen -use
}
::tcllsp::DefineOptions ttkbase {
    values -class -cursor -style -takefocus
}
::tcllsp::DefineOptions ttktext {
    values -anchor -compound -font -foreground -image -justify -padding -text -textvariable -underline -width -wraplength -state -background -relief
}
::tcllsp::DefineOptions ttkbutton {
    values -command -default
}
::tcllsp::DefineOptions ttkcheck {
    values -command -offvalue -onvalue -variable -value
}
::tcllsp::DefineOptions ttkentry {
    values -exportselection -font -foreground -invalidcommand -justify -show -state -textvariable -validate -validatecommand -width -xscrollcommand
}
::tcllsp::DefineOptions ttkcombo {
    values -height -postcommand -values
}
::tcllsp::DefineOptions ttkframe {
    values -borderwidth -height -padding -relief -width
}
::tcllsp::DefineOptions ttklframe {
    values -labelanchor -labelwidget -text -underline
}
::tcllsp::DefineOptions ttknotebook {
    values -height -padding -width
}
::tcllsp::DefineOptions ttkprogress {
    values -length -maximum -mode -orient -phase -value -variable
}
::tcllsp::DefineOptions ttkscale {
    values -command -from -length -orient -to -value -variable
}
::tcllsp::DefineOptions ttkscroll {
    values -command -orient
}
::tcllsp::DefineOptions ttktree {
    values -columns -displaycolumns -height -padding -selectmode -show -xscrollcommand -yscrollcommand
}
::tcllsp::DefineOptions ttkpaned {
    values -height -orient -width
}
::tcllsp::DefineOptions ttkspin {
    values -command -format -from -increment -to -values -wrap
}

namespace eval ::tcllsp {
    DefineWidget button        {wbase wtext wbutton} {flash invoke}
    DefineWidget label         {wbase wtext} {}
    DefineWidget checkbutton   {wbase wtext wbutton wcheck} {deselect flash invoke select toggle}
    DefineWidget radiobutton   {wbase wtext wbutton wcheck} {deselect flash invoke select}
    DefineWidget entry         {wbase wentry} {bbox delete get icursor index insert scan selection validate xview}
    DefineWidget spinbox       {wbase wentry wspin} {bbox delete get icursor identify index insert invoke scan selection set validate xview}
    DefineWidget frame         {wbase wframe} {}
    DefineWidget toplevel      {wbase wframe wtoplevel} {}
    DefineWidget labelframe    {wbase wframe wlabelframe} {}
    DefineWidget listbox       {wbase wlist} {activate bbox curselection delete get index insert itemcget itemconfigure nearest scan see selection size xview yview}
    DefineWidget text          {wbase wtextw} {bbox compare count debug delete dlineinfo dump edit get image index insert mark peer replace scan search see tag window xview yview}
    DefineWidget canvas        {wbase wcanvas} {addtag bbox bind canvasx canvasy coords create dchars delete dtag find focus gettags icursor imove index insert itemcget itemconfigure lower move moveto postscript raise rchars scale scan select type xview yview}
    DefineWidget scrollbar     {wbase wscroll} {activate delta fraction get identify set}
    DefineWidget scale         {wbase wscale} {coords get identify set}
    DefineWidget menu          {wbase wmenu} {activate add clone delete entrycget entryconfigure index insert invoke post postcascade type unpost xposition yposition}
    DefineWidget menubutton    {wbase wtext wmenubutton} {}
    DefineWidget message       {wbase wmessage} {}
    DefineWidget panedwindow   {wbase wpaned} {add forget identify panecget paneconfigure panes proxy sash}
    DefineWidget ttk::button       {ttkbase ttktext ttkbutton} {identify instate invoke state}
    DefineWidget ttk::label        {ttkbase ttktext} {identify instate state}
    DefineWidget ttk::checkbutton  {ttkbase ttktext ttkcheck} {identify instate invoke state}
    DefineWidget ttk::radiobutton  {ttkbase ttktext ttkcheck} {identify instate invoke state}
    DefineWidget ttk::menubutton   {ttkbase ttktext wmenubutton} {identify instate state}
    DefineWidget ttk::entry        {ttkbase ttkentry} {bbox delete get icursor identify index insert instate selection state validate xview}
    DefineWidget ttk::combobox     {ttkbase ttkentry ttkcombo} {bbox current delete get icursor identify index insert instate selection set state validate xview}
    DefineWidget ttk::spinbox      {ttkbase ttkentry ttkspin} {bbox delete get icursor identify index insert instate selection set state validate xview}
    DefineWidget ttk::frame        {ttkbase ttkframe} {identify instate state}
    DefineWidget ttk::labelframe   {ttkbase ttkframe ttklframe} {identify instate state}
    DefineWidget ttk::notebook     {ttkbase ttknotebook} {add forget hide identify index insert instate select state tab tabs}
    DefineWidget ttk::panedwindow  {ttkbase ttkpaned} {add forget identify insert instate pane panes sashpos state}
    DefineWidget ttk::progressbar  {ttkbase ttkprogress} {identify instate start state step stop}
    DefineWidget ttk::scale        {ttkbase ttkscale} {coords get identify instate set state}
    DefineWidget ttk::scrollbar    {ttkbase ttkscroll} {delta fraction get identify instate set state}
    DefineWidget ttk::separator    {ttkbase ttkpaned} {identify instate state}
    DefineWidget ttk::sizegrip     {ttkbase} {identify instate state}
    DefineWidget ttk::treeview     {ttkbase ttktree} {bbox children column delete detach exists focus heading identify index insert instate item move next parent prev see selection set state tag}
}
