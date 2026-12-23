# Tcl/Tk debug agent: SQLite databases.
#
# Part of debugger/agent.tcl, which sources the files of debugger/agent/ in
# order (see "Modules" there) into the ::tcldbg namespace.

# ---------------------------------------------------------------- SQLite databases
#
# Stop / Restart (terminate request), or VS Code gone: before the process
# ends, the agent rolls back the open transaction of every SQLite connection
# of the program and closes it. A process killed in the middle of a write
# can leave a database without a journal on disk (journal_mode MEMORY or
# OFF, synchronous OFF...) half written: "database disk image is malformed".
#
# Connections are found when they are opened, by a `leave` trace on
# `sqlite3`, added when the package is loaded (`leave` trace on `load`):
# in the program's interpreter and in the interpreters it creates (`leave`
# trace on `interp`). These callbacks run only when the program calls those
# commands: none of its other commands is traced for this, in any mode.
# A `delete` trace on each connection forgets it when it is closed.
#
# sqlDb([list <interp path> <connection>]): open connections; the path is
# relative to the agent's interpreter ({} for its own).
# sqlTold: 1 once the adapter knows the program has opened a database (it
# then waits longer for the agent at Stop, see shutdown in session.ts).

namespace eval ::tcldbg {
    variable sqlDb
    array set sqlDb {}
    variable sqlTold 0
}

# Command prefix of a callback, in interpreter `path` (aliases there).
proc ::tcldbg::sqlCb {path name} {
    if {$path eq ""} {
        return [list ::tcldbg::sql$name {}]
    }
    return ::tcldbgSql$name
}

# Watches interpreter `path` for SQLite connections.
proc ::tcldbg::sqlWatch {path} {
    if {$path ne ""} {
        foreach name {Loaded Opened Gone Interp} {
            if {[catch {interp alias $path ::tcldbgSql$name {} ::tcldbg::sql$name $path}]} {
                return
            }
        }
        # Interpreters that this one creates.
        catch {interp eval $path [list trace add execution ::interp leave [sqlCb $path Interp]]}
    }
    catch {interp eval $path [list trace add execution ::load leave [sqlCb $path Loaded]]}
    sqlHook $path
}

# `leave` trace of `load`: the sqlite3 package may have been loaded.
proc ::tcldbg::sqlLoaded {path args} {
    sqlHook $path
}

# Traces `sqlite3` in interpreter `path`, once it exists there.
proc ::tcldbg::sqlHook {path} {
    if {[catch {interp eval $path {namespace which -command ::sqlite3}} cmd] || $cmd eq ""} {
        return
    }
    if {$path eq ""} {
        set cb [sqlCb {} Opened]
    } else {
        # The caller's namespace: a name such as a::db is relative to it.
        set cb [list apply {{cmd code result op} {
            if {!$code} {
                ::tcldbgSqlOpened [uplevel 1 {namespace current}] [lindex $cmd 1]
            }
        }}]
    }
    if {[catch {interp eval $path {trace info execution ::sqlite3}} traces]} {
        return
    }
    foreach t $traces {
        if {[lindex $t 1] eq $cb} {
            return
        }
    }
    catch {interp eval $path [list trace add execution ::sqlite3 leave $cb]}
}

# A connection opened in interpreter `path`: in the agent's interpreter,
# called as the `leave` trace of `sqlite3`, else by its lambda (sqlHook).
proc ::tcldbg::sqlOpened {path args} {
    variable sqlDb
    variable sqlTold
    if {$path eq ""} {
        lassign $args cmd code
        if {$code} {
            return
        }
        set ns [uplevel 1 {namespace current}]
        set name [lindex $cmd 1]
    } else {
        lassign $args ns name
    }
    # Not a connection: sqlite3 -version, -has-codec...
    if {$name eq "" || [string index $name 0] eq "-"} {
        return
    }
    # tclsqlite creates an unqualified name in the global namespace.
    if {[string match ::* $name]} {
        set full $name
    } elseif {[string first :: $name] < 0} {
        set full ::$name
    } else {
        set full [string trimright $ns :]::$name
    }
    if {[catch {interp eval $path [list namespace which -command $full]} full] || $full eq ""} {
        return
    }
    set sqlDb([list $path $full]) 1
    catch {interp eval $path [list trace add command $full {rename delete} [sqlCb $path Gone]]}
    if {!$sqlTold} {
        set sqlTold 1
        event sqlite
    }
}

# `delete` trace of a connection: closed (or renamed).
proc ::tcldbg::sqlGone {path old new op} {
    variable sqlDb
    unset -nocomplain sqlDb([list $path $old])
    if {$op eq "rename" && $new ne ""} {
        set sqlDb([list $path $new]) 1
    }
}

# `leave` trace of `interp` in interpreter `path`: watches the interpreters
# it creates.
proc ::tcldbg::sqlInterp {path cmd code result op} {
    set sub [lindex $cmd 1]
    if {$code == 0 && [string length $sub] > 1
            && [string equal -length [string length $sub] $sub create]} {
        sqlWatch [list {*}$path {*}$result]
    }
}

# Rolls back the open transactions and closes the connections (see above).
proc ::tcldbg::sqlClose {} {
    variable sqlDb
    set closed 0
    set rolled 0
    foreach key [array names sqlDb] {
        unset sqlDb($key)
        lassign $key path name
        if {[catch {interp eval $path [list namespace which -command $name]} cmd]
                || $cmd eq ""
                || [catch {interp eval $path {namespace which -command ::sqlite3}} pkg]
                || $pkg eq ""} {
            continue
        }
        # An error here: no transaction open.
        if {![catch {interp eval $path [list $name eval ROLLBACK]}]} {
            incr rolled
        }
        if {![catch {interp eval $path [list $name close]}]} {
            incr closed
        }
    }
    if {$closed} {
        set msg "SQLite: $closed database(s) closed"
        if {$rolled} {
            append msg ", $rolled open transaction(s) rolled back"
        }
        event output category s console output s "$msg.\n"
    }
}

# Ends the process after closing the databases: Stop / Restart, or the
# adapter is gone.
