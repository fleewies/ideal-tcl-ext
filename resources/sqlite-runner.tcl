# SQLite query runner: reads one JSON request on stdin, writes one JSON result on stdout.
# Request: {database, sql, params:[{name,value,type}], mode, explain, maxRows}
# Used by src/sqlite/runner.ts through the configured tclsh.

set ::sqr_here [file dirname [file normalize [info script]]]
source [file join $::sqr_here .. lsp json.tcl]

fconfigure stdin -translation binary -encoding utf-8
fconfigure stdout -translation binary -encoding utf-8

namespace eval ::sqr {
    # Values set in the row array of `execute`, in order (see rowValue).
    variable values {}
}

proc ::sqr::finish {json} {
    puts -nonewline stdout $json
    flush stdout
    exit 0
}

proc ::sqr::fail {msg} {
    finish [json::obj ok false error [json::str $msg]]
}

# Converts a parameter value. Returns the value, or throws for a bad number.
proc ::sqr::convert {name value type} {
    switch -- $type {
        integer {
            set v [string trim $value]
            if {[regexp {^[-+]?[0-9]+$} $v]} {
                regsub {^([-+]?)0+(?=[0-9])} $v {\1} v
            }
            if {![string is wide -strict $v]} {
                error "Parameter $name: not an integer: $value"
            }
            return [expr {wide($v)}]
        }
        real {
            set v [string trim $value]
            if {![string is double -strict $v]} {
                error "Parameter $name: not a number: $value"
            }
            return [expr {double($v)}]
        }
        auto {
            set v [string trim $value]
            if {[regexp {^[-+]?[0-9]+$} $v]} {
                regsub {^([-+]?)0+(?=[0-9])} $v {\1} v
            }
            if {[string is wide -strict $v]} {
                return [expr {wide($v)}]
            }
            if {[string is double -strict $v]} {
                return [expr {double($v)}]
            }
            return $value
        }
        default {
            return $value
        }
    }
}

# Write trace on the row array of `db eval`. The array has one element for all
# the columns of the same name (SELECT a.id, b.id): only the order in which its
# elements are set gives the value of each column.
proc ::sqr::rowValue {array column op} {
    variable values
    upvar 1 $array row
    lappend values $row($column)
}

# Runs $sql with the parameters set as variables of this proc's frame (db eval
# reads $x / :x / @x there). Returns a dict: results truncated elapsed.
# After $max rows: $all 0 stops the script there, 1 runs it to its end
# without keeping the other rows.
proc ::sqr::execute {_sq_db _sq_sql _sq_params _sq_max _sq_null _sq_all} {
    foreach _sq_p $_sq_params {
        set _sq_name [dict get $_sq_p name]
        set _sq_type [dict get $_sq_p type]
        if {$_sq_type eq "null"} continue
        set _sq_val [convert $_sq_name [dict get $_sq_p value] $_sq_type]
        set _sq_q [namespace qualifiers $_sq_name]
        if {$_sq_q ne ""} {
            namespace eval $_sq_q {}
        }
        set $_sq_name $_sq_val
    }
    set _sq_results {}
    set _sq_cols {}
    set _sq_rows {}
    set _sq_count 0
    set _sq_first 1
    set _sq_trunc 0
    set ::sqr::values {}
    trace add variable _sq_row write ::sqr::rowValue
    set _sq_t0 [clock microseconds]
    $_sq_db eval $_sq_sql _sq_row {
        if {$_sq_count >= $_sq_max} {
            if {!$_sq_all} {
                set _sq_trunc 1
                break
            }
            # The statements after this one must run too.
            if {!$_sq_trunc} {
                set _sq_trunc 1
                trace remove variable _sq_row write ::sqr::rowValue
                set ::sqr::values {}
            }
            continue
        }
        if {$_sq_first || $_sq_row(*) ne $_sq_cols} {
            if {!$_sq_first} {
                lappend _sq_results [list $_sq_cols $_sq_rows]
            }
            set _sq_first 0
            set _sq_cols $_sq_row(*)
            set _sq_rows {}
        }
        set _sq_vals {}
        # (The list of the columns, element `*`, is set before the first row.)
        foreach _sq_v [lrange $::sqr::values end-[expr {[llength $_sq_cols] - 1}] end] {
            if {$_sq_v eq $_sq_null} {
                lappend _sq_vals null
            } else {
                lappend _sq_vals [json::str $_sq_v]
            }
        }
        set ::sqr::values {}
        lappend _sq_rows [json::arr $_sq_vals]
        incr _sq_count
    }
    set _sq_t1 [clock microseconds]
    if {$_sq_count > 0} {
        lappend _sq_results [list $_sq_cols $_sq_rows]
    }
    return [dict create results $_sq_results truncated $_sq_trunc \
        elapsed [expr {($_sq_t1 - $_sq_t0) / 1000.0}]]
}

proc ::sqr::main {} {
    if {[catch {package require sqlite3} msg]} {
        fail "The sqlite3 package is not available in [info nameofexecutable]: $msg"
    }
    set req [json::decode [read stdin]]
    set database [dict get $req database]
    set sql [dict get $req sql]
    set mode [dict get $req mode]
    set explain [expr {[dict exists $req explain] && [dict get $req explain]}]
    set max 500
    if {[dict exists $req maxRows] && [string is integer -strict [dict get $req maxRows]]} {
        set max [dict get $req maxRows]
    }
    set params {}
    if {[dict exists $req params]} {
        set params [dict get $req params]
    }

    if {![file isfile $database]} {
        fail "Database file not found: $database"
    }
    set readonly [expr {$mode eq "readonly" || $explain}]
    set null "\u0001NULL\u0001[clock microseconds]\u0001"
    if {[catch {
        sqlite3 ::sqr_db $database -create 0 -readonly $readonly
        ::sqr_db timeout 2000
        ::sqr_db nullvalue $null
    } msg]} {
        fail $msg
    }
    set version [::sqr_db version]
    set transact [expr {!$readonly}]
    if {$explain} {
        set sql "EXPLAIN QUERY PLAN $sql"
    }

    set before [::sqr_db total_changes]
    set err ""
    set failed 0
    if {$transact} {
        if {[catch {::sqr_db eval BEGIN} msg]} {
            ::sqr_db close
            fail $msg
        }
    }
    if {[catch {execute ::sqr_db $sql $params $max $null $transact} res]} {
        set failed 1
        set err $res
    }
    set changes [expr {[::sqr_db total_changes] - $before}]
    if {$transact} {
        # The Tcl interface has no autocommit query: a ROLLBACK/COMMIT that finds no
        # transaction means the SQL ended it.
        set ended "The query ended the transaction (COMMIT or ROLLBACK in the SQL); nothing more was done"
        if {$failed || $mode eq "rollback"} {
            if {[catch {::sqr_db eval ROLLBACK} msg] && !$failed} {
                set failed 1
                set err $ended
            }
        } elseif {[catch {::sqr_db eval COMMIT} msg]} {
            catch {::sqr_db eval ROLLBACK}
            set failed 1
            set err [expr {[string match "*no transaction is active*" $msg] ? $ended : $msg}]
        }
    }
    catch {::sqr_db close}
    if {$failed} {
        fail $err
    }

    set sets {}
    foreach rs [dict get $res results] {
        lassign $rs cols rows
        lappend sets [json::obj columns [json::strs $cols] rows [json::arr $rows]]
    }
    finish [json::obj \
        ok true \
        results [json::arr $sets] \
        truncated [json::bool [dict get $res truncated]] \
        changes [expr {$readonly ? 0 : $changes}] \
        elapsedMs [dict get $res elapsed] \
        sqliteVersion [json::str $version] \
        mode [json::str $mode] \
        explain [json::bool $explain]]
}

if {[catch {::sqr::main} msg]} {
    ::sqr::fail $msg
}
