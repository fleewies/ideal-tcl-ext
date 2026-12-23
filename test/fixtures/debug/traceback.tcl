# Debugger fixture: line numbers are used by the tests, keep them stable.
proc inner {x} {
    foreach i {1 2} {
        expr {1 / $x}
    }
}
oo::class create Calc {
    method run {x} {
        inner $x
    }
}
proc outer {} {
    set c [Calc new]
    $c run 0
}
if {[catch {outer}]} {
    puts stderr $::errorInfo
}
puts done
