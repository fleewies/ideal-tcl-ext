# Debugger fixture: line numbers are used by the tests, keep them stable.
proc inner {x} {
    set y [expr {$x * 2}]
    expr {$x / 0}
}
proc outer {} {
    if {[catch {inner 1} m]} { puts "caught: $m" }
    try { inner 2 } on error {} { puts "try caught" }
    set r [catch {
        foreach i {1 2} { inner $i }
    }]
    catch {package require no::such::package}
    inner 3
}
outer
