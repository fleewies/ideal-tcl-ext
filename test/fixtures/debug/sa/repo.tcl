# Debugger fixture: line numbers are used by the tests, keep them stable.
oo::class create Repo {
    variable db items
    constructor {d} {
        set db $d
        set items {}
    }
    method note {m} {
        lappend items $m
        return [llength $items]
    }
    method load {} {
        set out {}
        $db eval {select a, b from t order by a} row {
            # one row
            lappend out $row(a)

            if {$row(a) > 1} {
                set last $row(b)
            }
            set n [my note \
                $row(b)]
            dict set seen $row(a) $n
        }
        set done [llength $out]
        return $out
    }
}
