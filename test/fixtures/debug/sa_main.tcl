# Debugger fixture: line numbers are used by the tests, keep them stable.
package require sqlite3
source [file join [file dirname [info script]] sa repo.tcl]
sqlite3 db :memory:
db eval {create table t(a, b); insert into t values(1, 'x'),(2, 'y')}
set r [Repo new db]
set s [$r load]
set total 0
db eval {select a, b from t} {
    # a comment
    incr total $a

    if {$a > 1} {
        set big $b
    }
    set msg [format "%s-%s" \
        $a $b]
    $r note $msg
}
puts "s=$s total=$total"
