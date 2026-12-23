package require Tk
package require sqlite3
package require msgcat
namespace import ::msgcat::mc

source [file join [file dirname [info script]] lib.tcl]

proc main {argv} {
    set total [geo::area 3 4]
    log "area" $total [::geo::perimeter 1 2]
    set s [Shape new square]
    puts [$s describe]
    sqlite3 db :memory:
    db eval {CREATE TABLE t(x)}
    button .b -text [mc Quit] -command exit
    pack .b
    puts [::util::clamp 5 0 10]
    json::json2dict {{}}
    foreach {k v} {a 1 b 2} {
        lappend pairs $k=$v
    }
    return $total
}

main $argv
