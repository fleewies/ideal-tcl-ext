# Server-side timing of completion and signature help: sources the real server (without starting its loop), opens a
# 2000-line document and prints "<request> <median ms> <max ms>" for each probe. Usage: tclsh bench.tcl server.tcl
set server [lindex $argv 0]
source $server
set uri file:///bench/big.tcl
set body "proc p {} {\n  set a 1\n}\n"
set text [string repeat $body 667]
append text "oo::class create Dog {\n method bark {times {loud 1}} {}\n}\nset d \[Dog new\]\nset w \[button .b\]\n"
set lines [llength [split $text \n]]
set key [::tcllsp::Key $uri]
::tcllsp::SetDoc $key $uri $text 1
::tcllsp::Ensure $key
proc probe {name method line} {
    global uri lines
    set params [dict create textDocument [dict create uri $uri] position [dict create line $lines character [string length $line]]]
    return [list $name $method $line $params]
}
proc withLine {line} {
    global uri text key
    ::tcllsp::SetDoc $key $uri "$text$line" 1
    ::tcllsp::Ensure $key
}
foreach {name method line} {
    sub     Completion    {string }
    nested  Completion    {puts [dict }
    options Completion    {lsort -integer -}
    enum    Completion    {button .x -relief }
    widget  Completion    {.b }
    method  Completion    {$d }
    sig     SignatureHelp {string compare -nocase a }
    sigm    SignatureHelp {$d bark 1 }
} {
    withLine $line
    set params [dict create textDocument [dict create uri $uri] position [dict create line $lines character [string length $line]]]
    ::tcllsp::$method $params
    set times {}
    for {set i 0} {$i < 25} {incr i} {
        set t [lindex [time {::tcllsp::$method $params}] 0]
        lappend times [expr {$t / 1000.0}]
    }
    set times [lsort -real $times]
    puts "$name [lindex $times 12] [lindex $times end]"
}
