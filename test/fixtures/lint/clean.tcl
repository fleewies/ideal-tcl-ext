# Idiomatic Tcl that must not produce any lint finding (TCL001-TCL004).
namespace eval ::demo {
    variable count 0
    variable table
    array set table {a 1 b 2}
}

proc ::demo::add {a {b 2} args} {
    variable count
    global env
    upvar 1 caller loc
    set sum [expr {$a + $b}]
    foreach extra $args {
        incr sum $extra
    }
    foreach {k v} [array get ::demo::table] {
        lappend pairs $k=$v
    }
    lassign [list $sum $count] total n
    if {[catch {llength $pairs} len opts]} {
        puts "error: $len $opts"
    }
    try {
        set r [expr {$total / $n}]
    } on error {msg info} {
        puts "$msg $info"
    } finally {
        incr count
    }
    regexp {(\d+)-(\d+)} "1-2" whole first second
    puts "$whole $first $second $sum $loc $env(HOME) $::demo::count $len"
    return $total
}

proc scan_all {text} {
    set res {}
    foreach line [split $text \n] {
        if {[scan $line {%d %s} num word] == 2} {
            dict set res $word $num
        }
    }
    dict for {w n} $res {
        puts "$w=$n"
    }
    dict with res {
        puts done
    }
    switch -regexp -matchvar groups -- $text {
        {^(a)(b)$} {puts [lindex $groups 1]}
        default {puts none}
    }
    return $res
}

oo::class create Counter {
    variable n
    constructor {} {
        set n 0
    }
    method bump {by} {
        incr n $by
        return [expr {$n + $unknownIsNotChecked}]
    }
}

# Computed upvar: the proc is not analysed at all.
proc upvar_all {args} {
    foreach name $args {
        upvar 1 $name v_$name
    }
    return $anything
}

set limit 10
puts [expr {$limit * 2}]
puts [expr 1 + 2]
