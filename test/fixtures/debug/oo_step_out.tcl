# Debugger fixture: line numbers are used by the tests, keep them stable.
oo::class create Logger {
    method errorCount {} { return 0 }
}
Logger create log
oo::class create FillStore {
    method CheckSymbol {} {
        set x 0
        for {set i 0} {$i < 1000} {incr i} { incr x }
        return $x
    }
}
oo::define FillStore method LoadRows {} {
    set error [log errorCount]
    my CheckSymbol
    set done 1
}
oo::define FillStore method run {} {
    set a 1
    my LoadRows
    set b 2
    set c 3
}
set f [FillStore new]
$f run
puts done
oo::class create App {
    method go {z} {
        set p 1
        oo::define FillStore export LoadRows; $z LoadRows
        set q 2
        set r 3
    }
}
proc main {} {
    set z [FillStore new]
    [App new] go $z
    set s 4
}
main
puts end
oo::define App method loop {z} {
    foreach k {1 2 3} {
        if {$k > 0} {
            set v [$z LoadRows]
        }
        incr k
    }
    return $k
}
[App new] loop [FillStore new]
puts end2
