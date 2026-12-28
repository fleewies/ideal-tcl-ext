# Tcl/Tk debug agent: file keys, library files and error tracebacks.
#
# Part of debugger/agent.tcl, which sources the files of debugger/agent/ in
# order (see "Modules" there) into the ::tcldbg namespace.

# ---------------------------------------------------------------- Paths

proc ::tcldbg::fileKey {f} {
    variable keyCache
    if {[info exists keyCache($f)]} {
        return $keyCache($f)
    }
    set k [file normalize $f]
    if {$::tcl_platform(platform) eq "windows"} {
        set k [string tolower $k]
    }
    set keyCache($f) $k
    return $k
}

# True for files that are not the program's own code: the Tcl / Tk script
# libraries (init.tcl, auto-loading, Tk bindings...), and with "just my code"
# (userDirs set) every file outside the program's folders (packages, scripts
# of binary extensions...) unless it holds a breakpoint. The debugger neither
# stops, steps nor checks errors there, and does not trace their procs.
proc ::tcldbg::isLibrary {key} {
    variable libKey
    variable agentKeys
    variable userDirs
    if {[info exists libKey($key)]} {
        return $libKey($key)
    }
    set lib 0
    if {[dict exists $agentKeys $key]} {
        set lib 1
    } elseif {[llength $userDirs] && $key ne [fileKey $::tcldbg::script]
            && ![info exists ::tcldbg::bpFiles($key)]} {
        set lib 1
        foreach dir $userDirs {
            if {[string first $dir/ $key] == 0} {
                set lib 0
                break
            }
        }
    }
    # tcl.debug.skipFiles (unless the file holds a breakpoint).
    if {!$lib && [info exists ::tcldbg::skipPatterns] && $key ne [fileKey $::tcldbg::script]
            && ![info exists ::tcldbg::bpFiles($key)]} {
        foreach p $::tcldbg::skipPatterns {
            if {[string match $p $key]} {
                set lib 1
                break
            }
        }
    }
    # The folder holding tcl8.6 (and tk8.6, packages installed next to it).
    set dirs [list [file dirname [info library]]]
    if {[info exists ::tk_library]} {
        lappend dirs $::tk_library
    }
    foreach dir $dirs {
        if {[string first [fileKey $dir]/ $key] == 0} {
            set lib 1
        }
    }
    set libKey($key) $lib
    return $lib
}

# Library decisions depend on userDirs and on which files hold breakpoints.
proc ::tcldbg::resetLibrary {} {
    variable libKey
    variable rawKey
    array unset libKey
    array unset rawKey
    set ::tcldbg::lastFile {}
    set ::tcldbg::lastKey {}
}

# fileKey of a file name as given by [info frame], or "" for library files.
proc ::tcldbg::keyOf {raw} {
    variable rawKey
    if {![info exists rawKey($raw)]} {
        set key [fileKey [realFile $raw]]
        if {[isLibrary $key]} {
            set key {}
        }
        set rawKey($raw) $key
    }
    return $rawKey($raw)
}

# ---------------------------------------------------------------- Tracebacks
#
# Locations of the lines of an error traceback ($::errorInfo) that the
# program writes: {"i":<line index>,"file":...,"line":...} for each line
# that names a place, so that the Debug Console shows it as a link.
#     (file "/app/main.tcl" line 20)          a line of a file
#     (procedure "p" line 3)                  line 3 of the body of p
#     (class "::C" method "m" line 2)         line 2 of the body of method m
#     ("foreach" body line 2)                 counts from the entry below
# Entries are read from the bottom (outermost) up. Procs and methods are
# those of the program's files, known from their definition (onProc,
# onMethod); scripts run by uplevel / eval / apply are not located.
proc ::tcldbg::traceLinks {text} {
    if {![regexp {\n\s+\(.* line \d+\)} $text]} {
        return {}
    }
    set lines [split $text \n]
    set links {}
    set base {}
    for {set i [expr {[llength $lines] - 1}]} {$i >= 0} {incr i -1} {
        if {![regexp {^\s+\((.*) line (\d+)\)\s*$} [lindex $lines $i] -> what n]} {
            continue
        }
        set loc {}
        if {[regexp {^file "(.*)"$} $what -> f]} {
            set loc [list [file normalize $f] $n]
        } elseif {[regexp {^procedure "(.*)"$} $what -> p]} {
            set loc [procLine $p $n]
        } elseif {[regexp {^(class|object) "(.*)" method "(.*)"$} $what -> kind o m]} {
            set loc [methodLine $kind $o $m $n]
        } elseif {[regexp {^"([^"]+)" } $what -> c] && [llength $base]
                && [lindex [split $c] 0] ni {uplevel eval apply interp subst namespace}} {
            # A braced script argument of the command of the entry below,
            # starting on its line.
            set loc [list [lindex $base 0] [expr {[lindex $base 1] + $n - 1}]]
        }
        if {[llength $loc]} {
            lappend links [jobj i n $i file s [file nativename [lindex $loc 0]] line n [lindex $loc 1]]
        }
        set base $loc
    }
    return $links
}

# File line of line n of a body defined by the command at lines start..end.
proc ::tcldbg::traceBodyLine {key file start end body n} {
    set text [join [lrange [linesOf $key $file] $start-1 $end-1] \n]
    set at [string first $body $text]
    if {$at < 0} {
        return [list $file [expr {$start + $n - 1}]]
    }
    return [list $file [expr {$start + [regexp -all \n [string range $text 0 $at-1]] + $n - 1}]]
}

proc ::tcldbg::procLine {called n} {
    set want [string trimleft $called :]
    set found {}
    foreach name [array names ::tcldbg::procAt] {
        if {[string trimleft $name :] eq $want} {
            set found [list $name]
            break
        }
        if {[namespace tail $name] eq [namespace tail $want]} {
            lappend found $name
        }
    }
    if {[llength $found] != 1 || [catch {info body [lindex $found 0]} body]} {
        return {}
    }
    lassign $::tcldbg::procAt([lindex $found 0]) key file start end
    return [traceBodyLine $key $file $start $end $body $n]
}

proc ::tcldbg::methodLine {kind o m n} {
    variable meths
    if {[catch {
        if {$kind eq "class"} {
            set body [lindex [info class definition $o $m] 1]
        } else {
            set body [lindex [info object definition $o $m] 1]
        }
    }]} {
        return {}
    }
    foreach key [array names meths] {
        foreach e $meths($key) {
            lassign $e start end - name mbody
            if {$name eq $m && $mbody eq $body && [info exists ::tcldbg::keyFile($key)]} {
                return [traceBodyLine $key $::tcldbg::keyFile($key) $start $end $body $n]
            }
        }
    }
    return {}
}

proc ::tcldbg::captureOutput {} {
    # In a terminal (console "integratedTerminal" / "externalTerminal"), the
    # output goes there.
    if {[info exists ::env(TCLDBG_CONSOLE)]} {
        set console $::env(TCLDBG_CONSOLE)
        unset ::env(TCLDBG_CONSOLE)
        if {$console eq "terminal"} {
            return
        }
    }
    foreach {ch category} {stdout stdout stderr stderr} {
        if {$ch in [chan names]} {
            catch {
                chan configure $ch -buffering line
                chan push $ch [list ::tcldbg::capture $category $ch]
            }
        }
    }
}

# Opens a file of the program to read its text as `source` does: the main
# script in scriptEnc, a file sourced with -encoding in that one, the others
# in the system encoding.
proc ::tcldbg::openSource {file} {
    variable srcEnc
    set key [fileKey $file]
    set enc {}
    if {[info exists srcEnc($key)]} {
        set enc $srcEnc($key)
    } elseif {$key eq [fileKey $::tcldbg::script]} {
        set enc $::tcldbg::scriptEnc
    }
    set f [open $file r]
    if {$enc ne ""} {
        chan configure $f -encoding $enc
    }
    return $f
}
