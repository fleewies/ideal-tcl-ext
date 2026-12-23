# Timing driver for the built-in lint pass (docs/specs/linter.md, section 5).
# Usage: tclsh perf.tcl <path to lsp/server.tcl>
# Prints "<median ms> <lines> <findings> <diagnostics>" for Collect + Finish on a 2000-line document
# that is already parsed (Analyze runs before the clock starts, as in server.tcl's Ensure).
source [lindex $argv 0]

proc genDoc {} {
    set fh [open [file join [file dirname [info script]] perf_proc.tcl.in]]
    set tpl [read $fh]
    close $fh
    set out {}
    for {set i 0} {$i < 100} {incr i} {
        append out [string map [list @N@ $i] $tpl]
    }
    return $out
}

set text [genDoc]
set lines [llength [split $text \n]]
set times {}
for {set r 0} {$r < 7} {incr r} {
    set a [::tcllsp::Analyze $text]
    set t0 [clock microseconds]
    set found [::tcllsp::lint::Collect $text]
    lappend ct [expr {([clock microseconds] - $t0) / 1000.0}]
    dict set a lint $found
    set json [::tcllsp::lint::Finish perf $a $text {}]
    lappend times [expr {([clock microseconds] - $t0) / 1000.0}]
    set ::tclparse::memoOn 0
    ::tclparse::MemoReset
}
set times [lsort -real $times]
puts "[lindex $times 3] $lines [llength $found] [llength $json] collect=[lindex [lsort -real $ct] 3]"
