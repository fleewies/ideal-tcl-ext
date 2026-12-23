# Debugger fixture: line numbers are used by the tests, keep them stable.
proc rarely {} {
    return 0
}
proc spin {} {
    set i 0
    while {1} {
        incr i
    }
}
spin
