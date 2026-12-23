# Debugger fixture: line numbers are used by the tests, keep them stable.
package require sqlite3
sqlite3 db :memory:
db eval {create table t(a); insert into t values(1),(2)}
proc withTx {script} {
    uplevel 1 $script
}
oo::class create Runner {
    method run {script} {
        uplevel 1 $script
    }
}
proc work {} {
    set sum 0
    db eval {select a from t} {
        incr sum $a
        set last $a
    }
    db transaction {
        set tx [db onecolumn {select count(*) from t}]
    }
    withTx {
        set w 1
    }
    set r [Runner new]
    $r run {
        set m 1
    }
    db eval {select a from t} row {
        db transaction {
            set n $row(a)
        }
    }
    return $sum
}
set s [work]
puts "sum=$s"
