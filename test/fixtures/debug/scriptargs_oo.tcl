# Debugger fixture: line numbers are used by the tests, keep them stable.
package require sqlite3
sqlite3 db :memory:
db eval {create table t(a); insert into t values(1),(2)}
oo::class create Repo {
    variable db total
    constructor {} { set db ::db; set total 0 }
    method add {x} {
        incr total $x
        return $total
    }
    method sum {} {
        set n 0
        $db eval {select a from t} {
            incr n
            my add $a
            set last $a
        }
        set done 1
        return $total
    }
}
set r [Repo new]
set s [$r sum]
db eval {select a from t} {
    set g $a
    $r add $g
}
puts "s=$s"
