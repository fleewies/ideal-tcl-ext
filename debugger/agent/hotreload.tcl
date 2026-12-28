# Tcl/Tk debug agent: hot reload.
#
# Part of debugger/agent.tcl, which sources the files of debugger/agent/ in
# order (see "Modules" there) into the ::tcldbg namespace.

# ---------------------------------------------------------------- Hot reload
#
# After a file is saved, the procs and TclOO methods whose text changed are
# defined again, without running the rest of the file (no widget recreated,
# no database reopened). The new definitions are sourced from a temporary
# file that holds only them, each on the line it has in the saved file: Tcl
# then records that line for the proc (so breakpoints and the stack stay on
# the right lines) and the agent files the temporary name under the real
# one (fileOf, see realFile). Procs that only moved (lines added above) are
# defined again too, for the same reason. A running call goes on with the
# old code; the next calls use the new one. Not reloaded: code outside
# procs and methods, precompiled files, itcl, files the program did not load.

namespace eval ::tcldbg {
    # fileOf(<temporary file>): the real file; hotOn: 1 once there is one.
    variable fileOf
    array set fileOf {}
    variable hotOn 0
    # 1 while a definition is only compiled to check it (see onProc).
    variable hotSkip 0
    variable hotSeq 0
    # filesRead(<fileKey>): the Tcl files the program sourced or opened.
    variable filesRead
    array set filesRead {}
}

proc ::tcldbg::realFile {f} {
    if {$::tcldbg::hotOn && [info exists ::tcldbg::fileOf($f)]} {
        return $::tcldbg::fileOf($f)
    }
    return $f
}

# What Tcl keeps of a braced word: a backslash-newline and the blanks after
# it become one space (a list parse keeps them).
proc ::tcldbg::unfold {s} {
    return [regsub -all {(^|[^\\])((?:\\\\)*)\\\n[ \t]*} $s {\1\2 }]
}

proc ::tcldbg::qualify {ns name} {
    if {[string match ::* $name]} {
        return $name
    }
    return [string trimright $ns :]::$name
}

# The definitions of a script: a list of dicts {kind proc|method|constructor|
# destructor, name, class, args, body, line (first line of the command),
# text}. `ns`: namespace of the script; `cls`: the class when it is a class
# definition script. Raises an error when the text is not a complete script.
proc ::tcldbg::scanDefs {text first ns {cls {}}} {
    set out {}
    set buf {}
    set start $first
    set n $first
    foreach l [split $text \n] {
        if {$buf eq ""} {
            set start $n
            if {[regexp {^\s*(#|$)} $l]} {
                incr n
                continue
            }
            set buf $l
        } else {
            append buf \n $l
        }
        incr n
        if {![info complete $buf\n] || [regexp {(^|[^\\])(\\\\)*\\$} $buf]} {
            continue
        }
        set cmd $buf
        set buf {}
        if {[catch {llength $cmd} len]} {
            continue
        }
        set w0 [lindex $cmd 0]
        if {$cls eq ""} {
            if {$w0 in {proc ::proc} && $len == 4} {
                set name [lindex $cmd 1]
                if {![regexp {[$\[]} $name]} {
                    lappend out [dict create kind proc name [qualify $ns $name] \
                        args [unfold [lindex $cmd 2]] body [unfold [lindex $cmd 3]] line $start text $cmd]
                }
            } elseif {$w0 in {namespace ::namespace} && [lindex $cmd 1] eq "eval" && $len >= 4
                    && ![regexp {[$\[]} [lindex $cmd 2]]} {
                lappend out {*}[scanInner $cmd $start [qualify $ns [lindex $cmd 2]] {}]
            } elseif {$w0 in {oo::class ::oo::class} && [lindex $cmd 1] eq "create" && $len == 4
                    && ![regexp {[$\[]} [lindex $cmd 2]]} {
                lappend out {*}[scanInner $cmd $start $ns [qualify $ns [lindex $cmd 2]]]
            } elseif {$w0 in {oo::define ::oo::define} && $len >= 3 && ![regexp {[$\[]} [lindex $cmd 1]]} {
                set c [qualify $ns [lindex $cmd 1]]
                if {$len == 3} {
                    lappend out {*}[scanInner $cmd $start $ns $c]
                } else {
                    set d [defOf [lrange $cmd 2 end] $c $start $cmd]
                    if {$d ne ""} {
                        lappend out $d
                    }
                }
            }
        } else {
            set d [defOf $cmd $cls $start $cmd]
            if {$d ne ""} {
                lappend out $d
            }
        }
    }
    if {$buf ne ""} {
        error "incomplete command at line $start (missing close-brace, bracket or quote)"
    }
    return $out
}

# A method / constructor / destructor definition `words` of class `cls`.
proc ::tcldbg::defOf {words cls line text} {
    set w0 [lindex $words 0]
    set len [llength $words]
    if {$w0 eq "method" && $len == 4} {
        return [dict create kind method name [lindex $words 1] class $cls \
            args [unfold [lindex $words 2]] body [unfold [lindex $words 3]] line $line text $text]
    } elseif {$w0 eq "constructor" && $len == 3} {
        return [dict create kind constructor name constructor class $cls \
            args [unfold [lindex $words 1]] body [unfold [lindex $words 2]] line $line text $text]
    } elseif {$w0 eq "destructor" && $len == 2} {
        return [dict create kind destructor name destructor class $cls \
            args {} body [unfold [lindex $words 1]] line $line text $text]
    }
    return {}
}

# scanDefs on the script (last word) of a command that starts at `start`.
proc ::tcldbg::scanInner {cmd start ns cls} {
    set body [lindex $cmd end]
    set i [string last $body $cmd]
    if {$i < 0} {
        return {}
    }
    set off [regexp -all \n [string range $cmd 0 $i-1]]
    return [scanDefs $body [expr {$start + $off}] $ns $cls]
}

# The definition now in the program: {args body}, or "" when there is none.
proc ::tcldbg::liveDef {d} {
    switch -- [dict get $d kind] {
        proc {
            set name [dict get $d name]
            if {[info procs $name] eq ""} {
                return {}
            }
            set args {}
            foreach a [info args $name] {
                if {[info default $name $a dv]} {
                    lappend args [list $a $dv]
                } else {
                    lappend args $a
                }
            }
            return [list $args [info body $name]]
        }
        default {
            set cls [dict get $d class]
            if {![info object isa class $cls]} {
                return {}
            }
            if {[catch {
                switch -- [dict get $d kind] {
                    method { set r [info class definition $cls [dict get $d name]] }
                    constructor { set r [info class constructor $cls] }
                    destructor { set r [list {} [info class destructor $cls]] }
                }
            }]} {
                return {}
            }
            return [list [lindex $r 0] [lindex $r 1]]
        }
    }
}

# Argument lists compared as Tcl does: {{a}} == {a}, {b ""} == {b {}} (Tcl
# gives the second form back).
proc ::tcldbg::normArgs {args} {
    return [lmap a $args {expr {[llength $a] == 1 ? [lindex $a 0] : [list {*}$a]}}]
}

# Compiles a definition (a scratch proc) without running it. Returns "" when
# it is fine, else the error.
proc ::tcldbg::checkDef {d} {
    variable hotSkip
    # (Tcl compiles a script with a syntax error into code that fails when
    # it runs: the compile check below does not fail.)
    foreach part [list [dict get $d args] [dict get $d body]] {
        if {![info complete $part\n]} {
            return "syntax error (missing close-brace, bracket or quote)"
        }
    }
    set hotSkip 1
    try {
        proc ::tcldbg::hotCheck [dict get $d args] [dict get $d body]
        set code [::tcl::unsupported::disassemble proc ::tcldbg::hotCheck]
        # `"abc"def`: Tcl compiles the error itself (its text and its options, then `syntax`).
        if {[regexp {"(extra characters after close-(?:quote|brace))"\s*\n(?:[^\n]* push\d [^\n]*\n)?\s*\(\d+\) syntax } $code - msg]} {
            return "syntax error: $msg"
        }
        return {}
    } on error {msg} {
        return $msg
    } finally {
        catch {rename ::tcldbg::hotCheck {}}
        set hotSkip 0
    }
}

# Where a definition is registered now: the first line of its command.
proc ::tcldbg::knownLine {key d} {
    variable procAt
    variable meths
    if {[dict get $d kind] eq "proc"} {
        if {[info exists procAt([dict get $d name])]} {
            lassign $procAt([dict get $d name]) k - start
            if {$k eq $key} {
                return $start
            }
        }
        return {}
    }
    if {[info exists meths($key)]} {
        foreach m $meths($key) {
            lassign $m start - - mname body
            if {$mname eq [dict get $d name] && $body eq [dict get $d body]} {
                return $start
            }
        }
    }
    return {}
}

# `enter` trace on ::source and ::open: remembers the Tcl files the program
# reads (`open`: a file read and then evaluated).
proc ::tcldbg::onRead {cmd op} {
    catch {
        # (Not the agent's own reads: files with breakpoints, saved files.)
        if {[uplevel 1 {namespace current}] eq "::tcldbg"} {
            return
        }
        lassign $cmd name file
        if {[string match *source $name]} {
            set file [lindex $cmd end]
            if {[llength $cmd] == 4} {
                set ::tcldbg::srcEnc([fileKey $file]) [lindex $cmd 2]
            }
        } elseif {[string tolower [file extension $file]] ni {.tcl .tk .tm .itcl .itk .test}} {
            return
        }
        set ::tcldbg::filesRead([fileKey $file]) 1
    }
}

# Whether the program loaded the file with this key.
proc ::tcldbg::programRead {key} {
    if {[info exists ::tcldbg::filesRead($key)]} {
        return 1
    }
    # The same file through a link (VS Code may have the other path): it has
    # the same text. (Tcl cannot follow a link to a file on Windows.)
    if {[catch {readBinary $key} text]} {
        return 0
    }
    foreach k [array names ::tcldbg::filesRead] {
        if {![catch {readBinary $k} other] && $other eq $text} {
            return 1
        }
    }
    return 0
}

proc ::tcldbg::readBinary {file} {
    set f [open $file rb]
    try {
        return [read $f]
    } finally {
        close $f
    }
}

# 1 when the program has this very definition.
proc ::tcldbg::isLive {d} {
    set live [liveDef $d]
    return [expr {[llength $live]
        && [normArgs {*}[lindex $live 0]] eq [normArgs {*}[dict get $d args]]
        && [lindex $live 1] eq [dict get $d body]}]
}

# Sources a temporary file with the definitions of `todo` (list of {def
# same}), each on its own line. Returns {code message line}: the error of the
# first one that fails, and its line.
proc ::tcldbg::sourceDefs {todo file} {
    variable fileOf
    variable hotOn
    foreach item $todo {
        set d [lindex $item 0]
        set txt [dict get $d text]
        switch -- [dict get $d kind] {
            proc {
                regsub {^(\s*(?:::)?proc\s+)(\S+)} $txt "\\1[string map {\\ \\\\ & \\&} [dict get $d name]]" txt
            }
            default {
                regsub {^\s*oo::define\s+\S+\s+} $txt {} txt
                set txt "oo::define [dict get $d class] $txt"
            }
        }
        set at [dict get $d line]
        if {[info exists lines($at)]} {
            append lines($at) "; " $txt
        } else {
            set lines($at) $txt
        }
    }
    set max [lindex [lsort -integer [array names lines]] end]
    set out {}
    for {set i 1} {$i <= $max} {incr i} {
        if {[info exists lines($i)]} {
            lappend out $lines($i)
            # (A definition on several lines takes the next ones.)
            incr i [regexp -all \n $lines($i)]
        } else {
            lappend out ""
        }
    }
    set ch [file tempfile tmp tcldbg_hot.tcl]
    set tmp [file normalize $tmp]
    set fileOf($tmp) $file
    set hotOn 1
    resetLibrary
    try {
        chan configure $ch -encoding utf-8
        puts $ch [join $out \n]
        close $ch
        set rc [catch {uplevel #0 [list source -encoding utf-8 $tmp]} serr opts]
    } finally {
        catch {close $ch}
        catch {file delete $tmp}
    }
    set line 0
    if {$rc} {
        set line [dict get $opts -errorline]
        regexp {\(file "[^\n]*" line (\d+)\)} [dict get $opts -errorinfo] - line
    }
    return [list $rc $serr $line]
}

# Handles `hotreload <file>`. Returns the JSON body of the reply.
proc ::tcldbg::hotReload {file} {
    variable fileOf
    variable hotOn
    variable procAt
    variable hotSeq
    set key [fileKey $file]
    if {![programRead $key]} {
        # Another program's file: its procs may have the names of this one's.
        event output category s console output s "Hot reload : [file tail $file] ignor\u00e9, le programme ne l'a pas charg\u00e9\n"
        return [jobj reloaded r {[]} unchanged n 0 errors r {[]}]
    }
    if {[catch {
        set f [openSource $file]
        try {
            set text [read $f]
        } finally {
            close $f
        }
        set defs [scanDefs $text 1 ::]
    } err]} {
        set msg "Hot reload : erreur dans [file tail $file] : $err"
        event output category s console output s "$msg\n"
        return [jobj reloaded r {[]} unchanged n 0 errors r [jarr [list \
            [jobj name s [file tail $file] line n 0 message s $err]]]]
    }
    set todo {}
    set errors {}
    set unchanged 0
    set noClass {}
    foreach d $defs {
        if {[dict get $d kind] ne "proc"} {
            set cls [dict get $d class]
            if {![info object isa object $cls] || ![info object isa class $cls]} {
                # A class added to the file: one message, not one per method.
                if {$cls ni $noClass} {
                    lappend noClass $cls
                    lappend errors [list [dict replace $d name $cls] \
                        "cette classe n'existe pas dans le programme, relancez-le pour la charger"]
                }
                continue
            }
        }
        set known [knownLine $key $d]
        set same [isLive $d]
        if {$same && $known eq [dict get $d line]} {
            incr unchanged
            continue
        }
        if {$same && $known eq "" && [dict get $d kind] eq "proc"} {
            # Defined elsewhere than in this file (or by a script with no
            # file): same text, nothing to do.
            incr unchanged
            continue
        }
        if {!$same} {
            set e [checkDef $d]
            if {$e ne ""} {
                lappend errors [list $d $e]
                continue
            }
        }
        lappend todo [list $d $same]
    }
    set reloaded {}
    # (Tcl stops at a definition that fails: the ones after it are sourced
    # again without it.)
    while {[llength $todo]} {
        lassign [sourceDefs $todo $file] rc serr line
        set next {}
        if {$rc} {
            # The definition that failed: the first one of the command at
            # that line that is not in the program.
            set at 0
            set bad 0
            set i 0
            foreach item $todo {
                set l [dict get [lindex $item 0] line]
                if {$l <= $line && $l > $at} {
                    set at $l
                    set bad $i
                }
                incr i
            }
            for {set i $bad} {$i < [llength $todo]
                    && [dict get [lindex $todo $i 0] line] == $at} {incr i} {
                if {![isLive [lindex $todo $i 0]]} {
                    set bad $i
                    break
                }
            }
            lappend errors [list [lindex $todo $bad 0] $serr]
            set next [lrange $todo $bad+1 end]
            set todo [lrange $todo 0 $bad-1]
        }
        foreach item $todo {
            if {![lindex $item 1]} {
                lappend reloaded [lindex $item 0]
            }
        }
        set todo $next
    }
    # Everything read from the old text is out of date.
    variable staticProcs
    variable fileLines
    variable chunks
    variable caught
    variable errLoc
    variable scriptAt
    unset -nocomplain staticProcs($key) fileLines($key) chunks($key) ::tcldbg::mapOf($key)
    array unset caught
    array unset errLoc
    array unset ::tcldbg::errPlace
    array unset scriptAt
    catch {refreshFile $key $file}
    # Report.
    set names [lmap d $reloaded {dict get $d name}]
    if {[llength $reloaded]} {
        set msg "Hot reload : [llength $reloaded] recharg\u00e9(s) : [join $names {, }]"
        event output category s console output s "$msg\n"
    }
    foreach e $errors {
        lassign $e d m
        set msg "Hot reload : erreur dans [dict get $d name] (ligne [dict get $d line]) : $m"
        if {[llength [liveDef $d]]} {
            append msg ", ancienne version conserv\u00e9e"
        }
        event output category s console output s "$msg\n"
    }
    if {![llength $reloaded] && ![llength $errors]} {
        event output category s console output s "Hot reload : rien \u00e0 recharger dans [file tail $file]\n"
    }
    return [jobj reloaded r [jarr [lmap d $reloaded {jobj name s [dict get $d name] kind s [dict get $d kind]}]] \
        unchanged n $unchanged \
        errors r [jarr [lmap e $errors {jobj name s [dict get [lindex $e 0] name] line n [dict get [lindex $e 0] line] message s [lindex $e 1]}]]]
}

proc ::tcldbg::quit {code} {
    variable exiting
    variable quitting
    if {![info exists quitting]} {
        set quitting 1
        # No stop, step or error check while the program's hooks
        # (rollback_hook...) run.
        set exiting 1
        catch sqlClose
    }
    exit $code
}
