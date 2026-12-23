# Debugger fixture: Stop / Restart while a SQLite transaction is open.
# Usage: sqlite_tx.tcl <database> main|interp|nested loop|wait
package require sqlite3
proc work {dbfile how} {
    namespace eval ::app {}
    sqlite3 ::app::db $dbfile
    # Journal in memory, small page cache: the open transaction writes into
    # the file, which a killed process leaves corrupt.
    app::db eval {PRAGMA journal_mode=MEMORY; PRAGMA cache_size=10}
    app::db eval {CREATE TABLE t(x, b)}
    app::db transaction {
        for {set i 0} {$i < 500} {incr i} {
            app::db eval {INSERT INTO t VALUES('committed', randomblob(2000))}
        }
    }
    sqlite3 closed :memory:
    closed close
    sqlite3 reader $dbfile
    app::db eval {BEGIN}
    app::db eval {UPDATE t SET x = 'pending', b = randomblob(2100)}
    puts ready
    if {$how eq "wait"} {
        vwait ::forever
    }
    set i 0
    while 1 {
        incr i
    }
}
lassign $argv dbfile where how
set work [list proc work {dbfile how} [info body work]]
switch -- $where {
    main {
        work $dbfile $how
    }
    interp {
        set kid [interp create]
        interp eval $kid {package require sqlite3}
        interp eval $kid $work
        interp eval $kid [list work $dbfile $how]
    }
    nested {
        set kid [interp create]
        interp eval $kid [list set work $work]
        interp eval $kid [list set args [list $dbfile $how]]
        interp eval $kid {
            set grandkid [interp create]
            interp eval $grandkid {package require sqlite3}
            interp eval $grandkid $work
            interp eval $grandkid [list work {*}$args]
        }
    }
}
