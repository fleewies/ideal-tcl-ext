# Debugger fixture: line numbers are used by the tests, keep them stable.
oo::class create Logger {
    variable n
    constructor {} { set n 0 }
    method errorCount {} { return $n }
}
Logger create log
oo::class create FillStore {
    method CheckSymbol {} {
        set x 0
        for {set i 0} {$i < 1000} {incr i} { incr x }
        return $x
    }
    method FillStoreArea {} { return 1 }
}
oo::define FillStore method LoadRows {} {
    set sEdgesStoreLGlobal {}
    set error [log errorCount]
    my CheckSymbol
    if {[log errorCount] == $error} {
        my FillStoreArea
        my FillStoreArea
    }
}
set f [FillStore new]
oo::define FillStore method run {} { my LoadRows }
$f run
puts done
