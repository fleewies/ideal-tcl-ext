# Debugger fixture: line numbers are used by the tests, keep them stable.
proc neverCalled {} {
    return 0
}
proc worker {} {
    for {set i 0} {$i < 400} {incr i} {
        after 5
        update
        set ::marker $i
    }
    set ::done 1
}
after 0 worker
vwait ::done
puts "marker=$::marker"
