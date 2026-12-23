# Debugger fixture: line numbers are used by the tests, keep them stable.
oo::class create Topology {
    variable count
    constructor {} { set count 0 }
    method WalkRec {pathVar resultVar node depth} {
        upvar 1 $pathVar path $resultVar result
        incr count
        if {$node < 0} {
            set count -1
        }
        lappend path $node
        dict set result $node $depth
        if {$depth < 13} {
            foreach child [list [expr {$node * 2}] [expr {$node * 2 + 1}]] {
                my WalkRec path result $child [expr {$depth + 1}]
            }
        }
        set path [lrange $path 0 end-1]
        uplevel 1 [list set lastNode $node]
        return
    }
    method walk {resultVar} {
        upvar 1 $resultVar result
        set path {}
        my WalkRec path result 1 0
        return $count
    }
    method unused {} {
        return 0
    }
}
oo::class create Area {
    variable topo
    constructor {} { set topo [Topology new] }
    method createAreas {} {
        set result {}
        set n [$topo walk result]
        return [list $n [dict size $result]]
    }
}
oo::class create Store {
    method fillStoreArea {area} {
        set r [$area createAreas]
        set done 1
        return $r
    }
}
set z [Store new]
puts "areas=[$z fillStoreArea [Area new]]"
