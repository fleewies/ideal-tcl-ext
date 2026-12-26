#!/bin/sh
# the next line restarts \
exec tclsh "$0" "$@"
# Coverage fixture: its output must be the same with and without coverage; keep the line numbers.
puts [list script [file tail [info script]] [file tail $argv0]]
source -encoding utf-8 [file join [file dirname [info script]] sub.tcl]
puts "sub=[source [file join [file dirname [info script]] ret.tcl]]"
puts [catch {source [file join [file dirname [info script]] bad.tcl]} m o]
puts [string map [list [file dirname [info script]] D] [dict get $o -errorinfo]]
puts [catch {source nofile.tcl} m o]; puts [dict get $o -errorinfo]
puts [catch {source} m]; puts $m
proc p {x} {
    switch -regexp -matchvar mv -- $x {
        ^a -
        ^b { set r "ab [lindex $mv 0]"
        }
        {^c d$} {
            set r cd
        }
        zz -
        default {
            set r [string cat \
                [string toupper $x] \
                [string length $x]]
        }
    }
    return $r
}
puts [list [p abc] [p "c d"] [p q]]
set data {
    if {$x} {
        not code
    }
    proc foo {} {
        bar
    }
}
puts $data
array set arr {a,b 1 {c d} 2}
set {odd name} 5
puts "$arr(a,b) $arr(c d) ${odd name} [
    set arr(a,b)
]"
if {[string length "a\]b"] == 3 &&
    [string equal {[} "\["]} then {
    puts yes
} else {
    puts no
}
puts [apply {{a b} {
    set c [expr {$a + $b}]
    return $c
}} 1 2]
proc repeat {n body} { for {set i 0} {$i < $n} {incr i} { uplevel 1 $body } }
proc notscript {n list} {
    foreach l $list { puts "<$l>" }
}
repeat 2 {
    lappend acc x
}
notscript 1 {
    a b
    c
}
puts $acc
try {
    throw {A B} msg
} trap {A C} {} - trap {A B} {e} {
    puts "trapped $e"
} finally {
    puts fin
}
set i [interp create]
interp eval $i {
    set z 1
}
interp eval $i [list proc p [info args p] [info body p]]
puts [interp eval $i {p hello}]
proc co {} {
    yield [info coroutine]
    while 1 {
        yield y
    }
}
puts "[coroutine c1 co][c1]"
oo::class create A {
    variable v
    self method make {} {
        return [my new]
    }
    constructor {} {
        set v 1
    }
    method m {args} {
        lappend v {*}$args
        return $v
    }
    export m
}
oo::objdefine A {
    method hi {} {
        return hi
    }
}
puts [[A make] m 2 3][A hi]
proc unknownbody x "
    return \$x
"
puts [unknownbody 4]
foreach {a b} {1 2 3 4} {
    if {$a == 3} break
    puts $a$b
} ; # trailing { comment
eval {
    puts ev
}
namespace eval ::q {
    proc set {args} { return shadow }
    proc g {} {
        set x 1
        return [set y]
    }
}
puts [q::g]
puts [string is list [time {
    set a 1
} 2]]x
proc fails {x} {
    if {$x} {
        foreach a {1 2} {
            error "deep"
        }
    }
}
puts [catch {fails 1}]
puts $::errorInfo
package require sqlite3
sqlite3 db :memory:
db eval {create table t(a); insert into t values(1),(2)}
db eval {select a from t} {
    puts "row $a"
}
db transaction {
    puts [db eval {select count(*) from t}]
}
rename db {}
package require tcltest
tcltest::test t-1 {desc} -setup {
    set q 1
} -body {
    set q
} -result 1
tcltest::test t-2 {fails} -body {
    set q 5
} -result 6
fails 1
