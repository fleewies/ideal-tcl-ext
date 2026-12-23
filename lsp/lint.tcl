# Live linter for the Tcl language server (see docs/specs/linter.md).
#
# - Built-in checks (TCL002 unbraced expr, TCL004 variable read before set).
# - Nagelfar runner (asynchronous, one process per document).
# - Codes, "tcl.lint.ignore" and "# lint-ignore" filtering, rendering of the diagnostics.
#
# server.tcl calls Finish (diagnostics), Request (after a change or a save), Forget and Reset.

namespace eval ::tcllsp::lint {
    variable cfg [dict create enable 1 engine auto path {} debounce 500 ignore {}]
    # Findings of the walk: {start end message severity code}
    variable F {}
    variable Def {}
    variable Seen {}
    variable PF {}
    variable InProc 0
    variable Skip 0
    variable T {}
    # Nagelfar state, per document key.
    variable Want
    variable Timer
    variable Running
    variable Rerun
    variable Nag
    array set Want {}
    array set Timer {}
    array set Running {}
    array set Rerun {}
    array set Nag {}
    variable KillTimer
    array set KillTimer {}
    variable StateOut
    array set StateOut {}
    variable exe {}
    variable exeFor {}
    variable seq 0
    variable warned 0
}

proc ::tcllsp::lint::Configure {s} {
    variable cfg
    foreach {k sk} {enable lintEnable engine lintEngine path nagelfarPath debounce lintDebounce ignore lintIgnore} {
        if {[dict exists $s $sk]} {
            dict set cfg $k [dict get $s $sk]
        }
    }
}

proc ::tcllsp::lint::Reset {} {
    variable Want
    variable exeFor
    array unset Want
    set exeFor {}
}

proc ::tcllsp::lint::Forget {key} {
    variable Want
    variable Timer
    variable Nag
    variable Running
    variable Rerun
    after cancel [expr {[info exists Timer($key)] ? $Timer($key) : {}}]
    unset -nocomplain Want($key) Timer($key) Nag($key) Rerun($key)
    if {[info exists Running($key)]} {
        Kill $Running($key)
    }
}

# ------------------------------------------------------------ finishing the diagnostics

# items: {start end message severity code} from the analysis. Returns the LSP diagnostics (JSON).
proc ::tcllsp::lint::Finish {key a text items} {
    variable cfg
    variable Nag
    set out {}
    set nagelfar [NagelfarActive]
    foreach it $items {
        if {$nagelfar && [lindex $it 4] in {TCL003 TCL005}} {
            continue
        }
        lappend out [linsert $it end tcl]
    }
    if {[dict get $cfg enable]} {
        if {$nagelfar} {
            if {[info exists Nag($key)]} {
                set n [llength [dict get $a lineStarts]]
                set len [string length $text]
                foreach f $Nag($key) {
                    lassign $f line sev code msg
                    if {$line < 1 || $line > $n} {
                        continue
                    }
                    set s [lindex [dict get $a lineStarts] [expr {$line - 1}]]
                    set e [expr {$line < $n ? [lindex [dict get $a lineStarts] $line] - 1 : $len}]
                    while {$s < $e && [string index $text $s] in {" " "\t"}} {
                        incr s
                    }
                    lappend out [list $s $e $msg $sev $code nagelfar]
                }
            }
        } else {
            if {[dict exists $a lint]} {
                set found [dict get $a lint]
            } elseif {[catch {Run $text} found]} {
                ::tcllsp::Log "lint failed: $found\n$::errorInfo"
                set found {}
            }
            foreach it $found {
                lappend out [linsert $it end tcl]
            }
        }
    }
    set ignoreCodes [dict get $cfg ignore]
    set lineIgn [LineIgnores $a $text]
    set json {}
    foreach it $out {
        lassign $it s e msg sev code src
        if {$code in $ignoreCodes} {
            continue
        }
        if {[dict size $lineIgn]} {
            set l [LineOf [dict get $a lineStarts] $s]
            if {[dict exists $lineIgn $l]} {
                set codes [dict get $lineIgn $l]
                if {"*" in $codes || $code in $codes} {
                    continue
                }
            }
        }
        lappend json [::json::obj range [::tcllsp::Range $a $s $e] severity $sev code [::json::str $code] \
                          source [::json::str $src] message [::json::str [string trim $msg]]]
    }
    return $json
}

proc ::tcllsp::lint::LineOf {starts off} {
    set lo 0
    set hi [expr {[llength $starts] - 1}]
    while {$lo < $hi} {
        set mid [expr {($lo + $hi + 1) / 2}]
        if {[lindex $starts $mid] <= $off} {
            set lo $mid
        } else {
            set hi [expr {$mid - 1}]
        }
    }
    return $lo
}

# dict: line (0-based) -> list of codes, "*" for all.
proc ::tcllsp::lint::LineIgnores {a text} {
    set res {}
    if {[string first lint-ignore $text] < 0} {
        return $res
    }
    set starts [dict get $a lineStarts]
    foreach {whole grp} [regexp -all -inline -indices {#[ \t]*lint-ignore\y([^\n]*)} $text] {
        lassign $whole ms me
        lassign $grp gs ge
        set codes [regexp -all -inline {[A-Za-z0-9_]+} [string range $text $gs $ge]]
        if {![llength $codes]} {
            set codes *
        }
        set l [LineOf $starts $ms]
        dict set res $l [concat [expr {[dict exists $res $l] ? [dict get $res $l] : {}}] $codes]
        if {[string trim [string range $text [lindex $starts $l] [expr {$ms - 1}]]] eq ""} {
            incr l
            dict set res $l [concat [expr {[dict exists $res $l] ? [dict get $res $l] : {}}] $codes]
        }
    }
    return $res
}

# ------------------------------------------------------------ built-in checks

# Built-in findings computed by Ensure right after the analysis; "-" when not needed (disabled, Nagelfar).
proc ::tcllsp::lint::Collect {text} {
    if {![dict get $::tcllsp::lint::cfg enable] || [NagelfarActive]} {
        return -
    }
    if {[catch {Run $text} found]} {
        ::tcllsp::Log "lint failed: $found\n$::errorInfo"
        return {}
    }
    return $found
}

proc ::tcllsp::lint::Run {text} {
    variable F
    variable T
    variable Def
    variable Seen
    variable PF
    variable InProc
    variable Skip
    set F {}
    set T $text
    set Def {}
    set Seen {}
    set PF {}
    set InProc 0
    set Skip 0
    # Same parse mode as the analysis, so that its cached ranges are reused; errors are discarded.
    set savedErrors $::tclparse::errors
    try {
        lassign [::tclparse::Script $text 0 [string length $text] 0] cmds
        Cmds $cmds
    } finally {
        set ::tclparse::errors $savedErrors
    }
    return $F
}

proc ::tcllsp::lint::Cmds {cmds} {
    foreach c $cmds {
        Command $c
    }
}

proc ::tcllsp::lint::Script {w} {
    variable T
    if {$w eq "" || [dict get $w type] ne "brace"} {
        return
    }
    lassign [::tclparse::Script $T [dict get $w cs] [dict get $w ce] 0] cmds
    Cmds $cmds
}

# Runs a script with its own variable scope; check=1 for proc bodies.
proc ::tcllsp::lint::Scoped {w args check} {
    variable F
    variable Def
    variable Seen
    variable PF
    variable InProc
    variable Skip
    set saved [list $Def $Seen $PF $InProc $Skip]
    set Def {}
    foreach a $args {
        dict set Def $a 1
    }
    set Seen {}
    set PF {}
    set InProc $check
    set Skip 0
    Script $w
    if {$check && !$Skip} {
        lappend F {*}$PF
    }
    lassign $saved Def Seen PF InProc Skip
}

proc ::tcllsp::lint::Name {w} {
    if {$w eq "" || ![dict get $w literal] || [dict get $w expand]} {
        return {}
    }
    return [dict get $w value]
}

# Marks the variable named by word w as defined (a computed name disables TCL004 for the proc).
proc ::tcllsp::lint::Define {w} {
    variable Def
    variable Skip
    if {$w eq ""} {
        return
    }
    if {![dict get $w literal] || [dict get $w expand]} {
        set Skip 1
        return
    }
    set n [dict get $w value]
    regsub {\(.*$} $n {} n
    dict set Def $n 1
}

proc ::tcllsp::lint::DefineList {w} {
    variable Skip
    if {$w eq ""} {
        return
    }
    if {![dict get $w literal] || [dict get $w expand] || [catch {llength [dict get $w value]}]} {
        set Skip 1
        return
    }
    foreach n [dict get $w value] {
        dict set ::tcllsp::lint::Def [lindex $n 0] 1
    }
}

# Variable reads in a piece of text; sub-commands are walked separately by ReadRange.
proc ::tcllsp::lint::Reads {str base} {
    variable Def
    variable Seen
    variable PF
    foreach {m g1 g2 g3} [regexp -all -inline \
        {\$(?:\{([^\}\[\]]+)\}|([A-Za-z0-9_]+(?:::[A-Za-z0-9_]+)*)|(::[A-Za-z0-9_:]+))} $str] {
        set n [expr {$g1 ne "" ? $g1 : $g2}]
        if {$g3 ne "" || [dict exists $Def $n]} {
            continue
        }
        regsub {\(.*$} $n {} n
        if {$n eq "" || [string first :: $n] >= 0 || [dict exists $Def $n] || [dict exists $Seen $n]} {
            continue
        }
        # Slow path, only for a variable about to be reported: find its first unescaped occurrence
        foreach pat [list \$$n \${$n}] {
            set from 0
            while {[set p [string first $pat $str $from]] >= 0} {
                set bs 0
                while {$p - $bs - 1 >= 0 && [string index $str [expr {$p - $bs - 1}]] eq "\\"} {
                    incr bs
                }
                if {$bs % 2 == 0} {
                    break
                }
                set from [expr {$p + 1}]
            }
            if {$p >= 0} {
                break
            }
        }
        if {$p < 0} {
            continue
        }
        dict set Seen $n 1
        lappend PF [list [expr {$base + $p}] [expr {$base + $p + [string length $pat]}] \
                        "variable \"$n\" is read before it is set" 2 TCL004]
    }
}

# Reads of text[s, e) in order, walking the [command substitutions] where they occur.
proc ::tcllsp::lint::ReadRange {s e subs} {
    variable T
    variable InProc
    if {![llength $subs]} {
        if {$InProc} {
            set str [string range $T $s [expr {$e - 1}]]
            if {[string first \$ $str] >= 0} {
                Reads $str $s
            }
        }
        return
    }
    set pos $s
    foreach sub $subs {
        if {![llength $sub]} {
            continue
        }
        if {$InProc} {
            Reads [string range $T $pos [expr {[dict get [lindex $sub 0] start] - 1}]] $pos
        }
        Cmds $sub
        set pos [dict get [lindex $sub end] end]
    }
    if {$InProc} {
        Reads [string range $T $pos [expr {$e - 1}]] $pos
    }
}

# Reads of a quoted or bare word, and its command substitutions.
proc ::tcllsp::lint::ReadWord {w} {
    if {$w eq "" || [dict get $w type] eq "brace" || [dict get $w literal]} {
        return
    }
    ReadRange [dict get $w start] [dict get $w end] [dict get $w subs]
}

# Reads of a braced expression, and its command substitutions.
proc ::tcllsp::lint::ReadExpr {w} {
    variable T
    if {$w eq ""} {
        return
    }
    if {[dict get $w type] ne "brace"} {
        ReadWord $w
        return
    }
    set cs [dict get $w cs]
    set ce [dict get $w ce]
    ReadRange $cs $ce [::tclparse::ExprSubs $T $cs $ce]
}

proc ::tcllsp::lint::Command {cmd} {
    variable F
    variable InProc
    variable Skip
    set words [dict get $cmd words]
    set w0 [lindex $words 0]
    set n [expr {[llength $words] - 1}]
    set args [lrange $words 1 end]
    if {![dict get $w0 literal] || [dict get $w0 expand]} {
        foreach w $words {
            ReadWord $w
        }
        return
    }
    set name [string trimleft [dict get $w0 value] :]
    switch -- $name {
        expr {
            set bad 0
            foreach w $args {
                if {[dict get $w type] ne "brace" && ![dict get $w literal]} {
                    set bad 1
                }
            }
            if {$bad} {
                lappend F [list [dict get [lindex $args 0] start] [dict get [lindex $args end] end] \
                               "expr without braces: wrap the expression in \{\}" 2 TCL002]
            }
            foreach w $args {
                ReadExpr $w
            }
        }
        proc {
            if {$n == 3} {
                lassign $args wn wa wb
                ReadWord $wn
                set names {}
                if {[dict get $wa literal] && ![catch {llength [dict get $wa value]}]} {
                    foreach a [dict get $wa value] {
                        lappend names [lindex $a 0]
                    }
                }
                Scoped $wb $names 1
            }
        }
        method - constructor - destructor - body - itcl::body {
            if {$n >= 1} {
                set wb [lindex $args end]
                set names {}
                if {$n >= 2 && [dict get [lindex $args end-1] literal] && ![catch {llength [dict get [lindex $args end-1] value]}]} {
                    foreach a [dict get [lindex $args end-1] value] {
                        lappend names [lindex $a 0]
                    }
                }
                Scoped $wb $names 0
            }
        }
        oo::class - itcl::class - class {
            if {$n >= 1} {
                Scoped [lindex $args end] {} 0
            }
        }
        namespace {
            if {$n >= 3 && [Name [lindex $args 0]] eq "eval"} {
                ReadWord [lindex $args 1]
                Scoped [lindex $args end] {} 0
            } elseif {[Name [lindex $args 0]] eq "upvar"} {
                for {set i 3} {$i < $n} {incr i 2} {
                    Define [lindex $args $i]
                }
            } else {
                foreach w $args {
                    ReadWord $w
                }
            }
        }
        if {
            set i 0
            while {$i < $n} {
                ReadExpr [lindex $args $i]
                incr i
                if {[Name [lindex $args $i]] eq "then"} {
                    incr i
                }
                Script [lindex $args $i]
                incr i
                set kw [Name [lindex $args $i]]
                if {$kw eq "elseif"} {
                    incr i
                    continue
                }
                if {$kw eq "else"} {
                    incr i
                }
                Script [lindex $args $i]
                break
            }
        }
        while {
            ReadExpr [lindex $args 0]
            Script [lindex $args 1]
        }
        for {
            if {$n == 4} {
                Script [lindex $args 0]
                ReadExpr [lindex $args 1]
                Script [lindex $args 3]
                Script [lindex $args 2]
            }
        }
        foreach - lmap {
            for {set i 1} {$i < $n - 1} {incr i 2} {
                ReadWord [lindex $args $i]
            }
            for {set i 0} {$i < $n - 1} {incr i 2} {
                DefineList [lindex $args $i]
            }
            Script [lindex $args end]
        }
        catch {
            Script [lindex $args 0]
            foreach w [lrange $args 1 end] {
                Define $w
            }
        }
        try {
            Script [lindex $args 0]
            set i 1
            while {$i < $n} {
                switch -- [Name [lindex $args $i]] {
                    on - trap {
                        ReadWord [lindex $args $i+1]
                        DefineList [lindex $args $i+2]
                        Script [lindex $args $i+3]
                        incr i 4
                    }
                    finally {
                        Script [lindex $args $i+1]
                        incr i 2
                    }
                    default {
                        break
                    }
                }
            }
        }
        switch {
            Switch {*}$args
        }
        set {
            if {$n == 1} {
                set w [lindex $args 0]
                if {[dict get $w literal] && $InProc} {
                    ReadsName [dict get $w value] [dict get $w start]
                }
            } else {
                foreach w [lrange $args 1 end] {
                    ReadWord $w
                }
                Define [lindex $args 0]
            }
        }
        incr {
            foreach w [lrange $args 1 end] {
                ReadWord $w
            }
            Define [lindex $args 0]
        }
        append - lappend {
            foreach w [lrange $args 1 end] {
                ReadWord $w
            }
            Define [lindex $args 0]
        }
        global {
            foreach w $args {
                Define $w
            }
        }
        variable {
            for {set i 0} {$i < $n} {incr i 2} {
                Define [lindex $args $i]
                ReadWord [lindex $args $i+1]
            }
        }
        upvar {
            if {$n % 2} {
                set args [lrange $args 1 end]
            }
            for {set i 0} {$i < [llength $args]} {incr i 2} {
                set o [lindex $args $i]
                if {![dict get $o literal] || [dict get $o expand]} {
                    set Skip 1
                }
            }
            for {set i 1} {$i < [llength $args]} {incr i 2} {
                Define [lindex $args $i]
            }
            foreach w $args {
                ReadWord $w
            }
        }
        lassign {
            ReadWord [lindex $args 0]
            foreach w [lrange $args 1 end] {
                Define $w
            }
        }
        regexp - regsub {
            set i 0
            while {$i < $n} {
                set o [Name [lindex $args $i]]
                if {$o eq "--"} {
                    incr i
                    break
                }
                if {[string index $o 0] ne "-" || $o eq ""} {
                    break
                }
                if {$o in {-start}} {
                    incr i
                }
                incr i
            }
            set rest [lrange $args $i end]
            set fixed [expr {$name eq "regexp" ? 2 : 3}]
            set inline [expr {[lsearch -exact [lmap w [lrange $args 0 [expr {$i - 1}]] {Name $w}] -inline] >= 0}]
            foreach w [lrange $args 0 [expr {$i + $fixed - 1}]] {
                ReadWord $w
            }
            if {!$inline} {
                foreach w [lrange $rest $fixed end] {
                    Define $w
                }
            }
        }
        scan {
            foreach w [lrange $args 0 1] {
                ReadWord $w
            }
            foreach w [lrange $args 2 end] {
                Define $w
            }
        }
        binary {
            if {[Name [lindex $args 0]] eq "scan"} {
                foreach w [lrange $args 1 2] {
                    ReadWord $w
                }
                foreach w [lrange $args 3 end] {
                    Define $w
                }
            } else {
                foreach w $args {
                    ReadWord $w
                }
            }
        }
        gets {
            ReadWord [lindex $args 0]
            Define [lindex $args 1]
        }
        array {
            if {[Name [lindex $args 0]] eq "set"} {
                Define [lindex $args 1]
            }
            foreach w $args {
                ReadWord $w
            }
        }
        dict {
            Dict {*}$args
        }
        info {
            if {[Name [lindex $args 0]] eq "default" && $n == 4} {
                Define [lindex $args 3]
            }
            foreach w $args {
                ReadWord $w
            }
        }
        uplevel - eval - subst - source {
            if {$InProc} {
                set Skip 1
            }
            foreach w $args {
                ReadWord $w
            }
        }
        default {
            foreach w $args {
                ReadWord $w
            }
        }
    }
}

proc ::tcllsp::lint::ReadsName {n base} {
    variable Def
    variable Seen
    variable PF
    regsub {\(.*$} $n {} n
    if {$n eq "" || [string first :: $n] >= 0 || [dict exists $Def $n] || [dict exists $Seen $n]} {
        return
    }
    dict set Seen $n 1
    lappend PF [list $base [expr {$base + [string length $n]}] "variable \"$n\" is read before it is set" 2 TCL004]
}

proc ::tcllsp::lint::Dict {args} {
    variable Skip
    set sub [Name [lindex $args 0]]
    set rest [lrange $args 1 end]
    switch -- $sub {
        set - unset - lappend - incr - append {
            Define [lindex $rest 0]
            foreach w [lrange $rest 1 end] {
                ReadWord $w
            }
        }
        for - map {
            DefineList [lindex $rest 0]
            ReadWord [lindex $rest 1]
            Script [lindex $rest end]
        }
        with {
            set Skip 1
            Script [lindex $rest end]
        }
        update {
            ReadWord [lindex $rest 0]
            for {set i 2} {$i < [llength $rest] - 1} {incr i 2} {
                Define [lindex $rest $i]
            }
            Script [lindex $rest end]
        }
        default {
            foreach w $rest {
                ReadWord $w
            }
        }
    }
}

proc ::tcllsp::lint::Switch {args} {
    variable T
    set n [llength $args]
    set i 0
    while {$i < $n} {
        set o [Name [lindex $args $i]]
        if {$o eq "--"} {
            incr i
            break
        }
        if {[string index $o 0] ne "-" || $o eq ""} {
            break
        }
        if {$o in {-matchvar -indexvar}} {
            Define [lindex $args $i+1]
            incr i
        }
        incr i
    }
    ReadWord [lindex $args $i]
    incr i
    set rest [lrange $args $i end]
    if {[llength $rest] == 1 && [dict get [lindex $rest 0] type] eq "brace"} {
        set w [lindex $rest 0]
        set ws [::tclparse::ListWords $T [dict get $w cs] [dict get $w ce]]
    } else {
        set ws $rest
    }
    for {set j 1} {$j < [llength $ws]} {incr j 2} {
        Script [lindex $ws $j]
    }
}

# ------------------------------------------------------------ Nagelfar

proc ::tcllsp::lint::FindNagelfar {} {
    variable cfg
    variable exe
    variable exeFor
    set want [dict get $cfg path]
    if {$exeFor eq [list $want]} {
        return $exe
    }
    set exe {}
    if {$want ne ""} {
        if {[file isfile $want]} {
            set exe $want
        }
    } else {
        set sep [expr {$::tcl_platform(platform) eq "windows" ? ";" : ":"}]
        foreach d [split [expr {[info exists ::env(PATH)] ? $::env(PATH) : {}}] $sep] {
            foreach f {nagelfar nagelfar.exe nagelfar.tcl} {
                set p [file join $d $f]
                if {$d ne "" && [file isfile $p]} {
                    set exe $p
                    break
                }
            }
            if {$exe ne ""} {
                break
            }
        }
    }
    set exeFor [list $want]
    return $exe
}

proc ::tcllsp::lint::NagelfarActive {} {
    variable cfg
    variable warned
    if {![dict get $cfg enable] || [dict get $cfg engine] eq "builtin"} {
        return 0
    }
    if {[FindNagelfar] eq ""} {
        if {[dict get $cfg engine] eq "nagelfar" && !$warned} {
            set warned 1
            ::tcllsp::Log "lint: Nagelfar not found, using the built-in checks"
        }
        return 0
    }
    return 1
}

# Called after each change (force=0, debounced) and on save (force=1).
proc ::tcllsp::lint::Request {key {force 0}} {
    variable cfg
    variable Want
    variable Timer
    if {![NagelfarActive] || ![info exists ::tcllsp::Docs($key)]} {
        return
    }
    set text [dict get $::tcllsp::Docs($key) text]
    if {!$force && [info exists Want($key)] && $Want($key) eq $text} {
        return
    }
    set Want($key) $text
    if {[info exists Timer($key)]} {
        after cancel $Timer($key)
    }
    set delay [expr {$force ? 0 : [dict get $cfg debounce]}]
    set Timer($key) [after $delay [list ::tcllsp::lint::Start $key]]
}

proc ::tcllsp::lint::TempDir {} {
    foreach v {TMPDIR TEMP TMP} {
        if {[info exists ::env($v)] && [file isdirectory $::env($v)]} {
            return $::env($v)
        }
    }
    return [expr {[file isdirectory /tmp] ? "/tmp" : "."}]
}

proc ::tcllsp::lint::Start {key} {
    variable Running
    variable Rerun
    variable Timer
    variable seq
    unset -nocomplain Timer($key)
    if {![info exists ::tcllsp::Docs($key)] || ![NagelfarActive]} {
        return
    }
    if {[info exists Running($key)]} {
        set Rerun($key) 1
        return
    }
    set text [dict get $::tcllsp::Docs($key) text]
    set tmp [file join [TempDir] tcllsp-lint-[pid]-[incr seq].tcl]
    set exe [FindNagelfar]
    if {[string tolower [file extension $exe]] eq ".tcl"} {
        set cmd [list [info nameofexecutable] $exe $tmp]
    } else {
        set cmd [list $exe $tmp]
    }
    if {[catch {
        set fh [open $tmp w]
        fconfigure $fh -encoding utf-8
        puts -nonewline $fh $text
        close $fh
        set ch [open |[concat $cmd {2>@1}] r]
        fconfigure $ch -blocking 0 -encoding utf-8
    } err]} {
        ::tcllsp::Log "lint: cannot start Nagelfar: $err"
        catch {file delete $tmp}
        return
    }
    set Running($key) $ch
    set state [dict create out {} tmp $tmp text $text]
    fileevent $ch readable [list ::tcllsp::lint::Readable $key $ch [list $state]]
    set ::tcllsp::lint::KillTimer($ch) [after 20000 [list ::tcllsp::lint::Kill $ch]]
}

proc ::tcllsp::lint::Kill {ch} {
    catch {
        set p [pid $ch]
        if {$::tcl_platform(platform) eq "windows"} {
            exec taskkill /F /PID $p
        } else {
            exec kill $p
        }
    }
}

proc ::tcllsp::lint::Readable {key ch stateRef} {
    variable Running
    variable Rerun
    variable Nag
    variable StateOut
    if {![info exists StateOut($ch)]} {
        set StateOut($ch) {}
    }
    append StateOut($ch) [read $ch]
    if {![eof $ch]} {
        return
    }
    fconfigure $ch -blocking 1
    catch {close $ch}
    set out $StateOut($ch)
    unset StateOut($ch)
    set state [lindex $stateRef 0]
    catch {file delete [dict get $state tmp]}
    if {[info exists ::tcllsp::lint::KillTimer($ch)]} {
        after cancel $::tcllsp::lint::KillTimer($ch)
        unset ::tcllsp::lint::KillTimer($ch)
    }
    unset -nocomplain Running($key)
    if {![info exists ::tcllsp::Docs($key)]} {
        return
    }
    set found {}
    foreach line [split $out \n] {
        if {[regexp {^(?:.*: )?Line +([0-9]+): ([EWN]) (.*)$} [string trimright $line \r] -> l kind msg]} {
            switch $kind {
                E {lappend found [list $l 1 TCL100 $msg]}
                W {lappend found [list $l 2 TCL101 $msg]}
                N {lappend found [list $l 3 TCL102 $msg]}
            }
        }
    }
    set current [dict get $::tcllsp::Docs($key) text]
    if {[info exists Rerun($key)] || $current ne [dict get $state text]} {
        # Computed for a text that is no longer current: drop it and run again
        unset -nocomplain Rerun($key)
        Start $key
        return
    }
    set Nag($key) $found
    ::tcllsp::Publish $key
}
