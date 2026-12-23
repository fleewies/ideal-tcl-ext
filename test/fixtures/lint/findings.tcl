# Each line ends with "# expect: <codes>" when it must report them; no marker means no diagnostic.
proc demo {a {b 2}} {
    set ok [expr {$a + $b}]
    set bad [expr $a + $b] ;# expect: TCL002
    puts $ok$bad
    puts $missing ;# expect: TCL004
    puts $missing
    puts $gone $a ;# expect: TCL004
    expr $a * 2 ;# lint-ignore TCL002
    set late $early ;# expect: TCL004
    set early 1
    # lint-ignore TCL004
    puts $ignored
    puts $ignoredToo ;# lint-ignore
}
proc second {} {
    puts $missing ;# expect: TCL004
    if {1} {
        puts [expr $x] ;# expect: TCL002 TCL004
    }
}
expr $top ;# expect: TCL002
