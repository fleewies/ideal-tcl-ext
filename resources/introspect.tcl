# Child process of the package analysis: loads one package in a fresh interpreter and prints its
# signature as JSON: in outFile, or on stdout as one line prefixed with @@TCLLS@@ (see docs/specs/package-analysis.md).
#
# usage: tclsh|wish introspect.tcl name version exact autoPathList ?probe(1|0)? ?outFile?
package require Tcl 8.6

set dir [file dirname [file normalize [info script]]]
source [file join $dir .. lsp json.tcl]

proc Args {a} {
    set out {}
    foreach x $a {
        lappend out [expr {[dict exists $x default] ? [json::obj name [json::str [dict get $x name]] \
            default [json::str [dict get $x default]]] : [json::obj name [json::str [dict get $x name]]]}]
    }
    return [json::arr $out]
}

proc Subs {list} {
    set out {}
    foreach s $list {
        lappend out [json::obj name [json::str [dict get $s name]] args [Args [dict get $s args]] \
            subcommands [Subs [dict get $s subcommands]] options [json::strs [dict get $s options]]]
    }
    return [json::arr $out]
}

proc Methods {list} {
    set out {}
    foreach m $list {
        lappend out [json::obj name [json::str [dict get $m name]] args [Args [dict get $m args]]]
    }
    return [json::arr $out]
}

proc Command {c} {
    set parts [list name [json::str [dict get $c name]] kind [json::str [dict get $c kind]] \
        args [Args [dict get $c args]] subcommands [Subs [dict get $c subcommands]] \
        options [json::strs [dict get $c options]]]
    if {[dict exists $c methods]} {
        lappend parts methods [Methods [dict get $c methods]] constructor [Args [dict get $c constructor]] \
            superclasses [json::strs [dict get $c superclasses]]
    }
    return [json::obj {*}$parts]
}

# The result goes to a file when one is given (wish has no usable stdout on Windows), else to stdout.
proc Emit {json} {
    global outFile
    if {$outFile ne ""} {
        set ch [open $outFile w]
        fconfigure $ch -encoding utf-8
        puts -nonewline $ch $json
        close $ch
    } else {
        puts "@@TCLLS@@ $json"
        flush stdout
    }
}

lassign $argv name version exact extra probe outFile
if {$probe eq ""} {set probe 1}
if {[info commands wm] ne ""} {
    catch {wm withdraw .}
}
set paths $::auto_path
foreach p $extra {
    if {[file isdirectory $p]} {
        set paths [linsert $paths 0 $p]
        catch {::tcl::tm::path add $p}
    }
}
set child [interp create]
$child eval [list set auto_path $paths]
$child eval [list ::tcl::tm::path add {*}[::tcl::tm::path list]]
$child eval [list source [file join $dir introspect-core.tcl]]
if {[catch {$child eval [list ::__ix::Run $name $version $exact [expr {[clock milliseconds] + 8000}] $probe]} res opts]} {
    Emit [json::obj error [json::str $res]]
} else {
    set cmds {}
    foreach c [dict get $res commands] {
        lappend cmds [Command $c]
    }
    Emit [json::obj package [json::str [dict get $res package]] version [json::str [dict get $res version]] \
        truncated [json::bool [dict get $res truncated]] commands [json::arr $cmds]]
}
exit 0
