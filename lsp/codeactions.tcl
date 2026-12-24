# Code actions (textDocument/codeAction): quick fixes for the linter's diagnostics and source actions on
# "package require". Specification: docs/specs/code-actions.md.
#
# server.tcl calls ::tcllsp::codeactions::Request with the request params and sends the result back.
# Other modules can enrich the command -> package table with ::tcllsp::codeactions::RegisterPackage.

namespace eval ::tcllsp::codeactions {
    # {pattern package} entries, most recent first. The pattern is a glob on the command name.
    variable pkgTable {}
}

# ------------------------------------------------------------ package table

proc ::tcllsp::codeactions::RegisterPackage {pattern package} {
    variable pkgTable
    set pkgTable [linsert $pkgTable 0 [list $pattern $package]]
}

proc ::tcllsp::codeactions::PackageFor {cmd} {
    variable pkgTable
    set cmd [string trimleft $cmd :]
    foreach e $pkgTable {
        if {[string match [lindex $e 0] $cmd]} {
            return [lindex $e 1]
        }
    }
    return {}
}

namespace eval ::tcllsp::codeactions {
    foreach {pat pkg} {
        sqlite3 sqlite3
        http::* http
        mc msgcat mcset msgcat mcmax msgcat msgcat::* msgcat
        dom tdom domNode tdom expat tdom tdom tdom
    } {
        RegisterPackage $pat $pkg
    }
    foreach p {base64 md5 sha1 sha256 crc32 json csv cmdline fileutil textutil uri uuid logger ncgi html yaml} {
        RegisterPackage ${p}::* $p
    }
    foreach p {struct::list struct::set struct::stack struct::queue struct::tree struct::graph struct::matrix
        struct::record struct::pool struct::prioqueue struct::skiplist} {
        RegisterPackage $p $p
        RegisterPackage ${p}::* $p
    }
}

# ------------------------------------------------------------ text helpers

proc ::tcllsp::codeactions::LineStartOf {text off} {
    if {$off <= 0} {
        return 0
    }
    return [expr {[string last \n $text [expr {$off - 1}]] + 1}]
}

proc ::tcllsp::codeactions::LineEndOf {text off} {
    set e [string first \n $text $off]
    return [expr {$e < 0 ? [string length $text] : $e}]
}

proc ::tcllsp::codeactions::LineIndex {a off} {
    return [::tcllsp::lint::LineOf [dict get $a lineStarts] $off]
}

proc ::tcllsp::codeactions::Indent {line} {
    regexp {^[ \t]*} $line m
    return $m
}

proc ::tcllsp::codeactions::Levenshtein {s t} {
    set n [string length $s]
    set m [string length $t]
    if {$n == 0} {return $m}
    if {$m == 0} {return $n}
    set prev {}
    for {set j 0} {$j <= $m} {incr j} {
        lappend prev $j
    }
    for {set i 1} {$i <= $n} {incr i} {
        set cur [list $i]
        set si [string index $s [expr {$i - 1}]]
        for {set j 1} {$j <= $m} {incr j} {
            set cost [expr {$si eq [string index $t [expr {$j - 1}]] ? 0 : 1}]
            lappend cur [expr {min([lindex $prev $j] + 1, [lindex $cur [expr {$j - 1}]] + 1,
                                   [lindex $prev [expr {$j - 1}]] + $cost)}]
        }
        set prev $cur
    }
    return [lindex $prev $m]
}

# ------------------------------------------------------------ JSON

# An edit is {start end newText} on the document text.
proc ::tcllsp::codeactions::EditJson {a edit} {
    lassign $edit s e t
    ::json::obj range [::tcllsp::Range $a $s $e] newText [::json::str $t]
}

proc ::tcllsp::codeactions::Action {a uri title kind edits {diag {}} {preferred 0}} {
    set edits [lsort -integer -index 0 $edits]
    set js {}
    foreach e $edits {
        lappend js [EditJson $a $e]
    }
    set f [list title [::json::str $title] kind [::json::str $kind]]
    if {$diag ne ""} {
        lappend f diagnostics [::json::arr [list [DiagJson $diag]]]
    }
    if {$preferred} {
        lappend f isPreferred true
    }
    lappend f edit [::json::obj changes [::json::obj $uri [::json::arr $js]]]
    # {signature json}: the signature lets the caller drop identical actions
    list [list $title $kind $edits] [::json::obj {*}$f]
}

proc ::tcllsp::codeactions::DiagJson {d} {
    set r [dict get $d range]
    set f [list range [::json::obj \
        start [::json::obj line [dict get $r start line] character [dict get $r start character]] \
        end [::json::obj line [dict get $r end line] character [dict get $r end character]]]]
    foreach k {severity} {
        if {[dict exists $d $k] && [dict get $d $k] ne ""} {
            lappend f $k [dict get $d $k]
        }
    }
    foreach k {code source message} {
        if {[dict exists $d $k]} {
            lappend f $k [::json::str [dict get $d $k]]
        }
    }
    ::json::obj {*}$f
}

# ------------------------------------------------------------ request

proc ::tcllsp::codeactions::KindWanted {only kind} {
    if {![llength $only]} {
        return 1
    }
    foreach o $only {
        if {$kind eq $o || [string match $o.* $kind]} {
            return 1
        }
    }
    return 0
}

proc ::tcllsp::codeactions::Request {params} {
    set uri [dict get $params textDocument uri]
    set key [::tcllsp::Key $uri]
    if {![::tcllsp::Ensure $key]} {
        return {[]}
    }
    set doc $::tcllsp::Docs($key)
    set text [dict get $doc text]
    set a [dict get $doc analysis]
    set eol [expr {[dict exists $doc eol] ? [dict get $doc eol] : "\n"}]
    set ctx [expr {[dict exists $params context] ? [dict get $params context] : {}}]
    set only [expr {[dict exists $ctx only] ? [dict get $ctx only] : {}}]
    set diags [expr {[dict exists $ctx diagnostics] ? [dict get $ctx diagnostics] : {}}]
    set rs [::tcllsp::Offset $a $text [dict get $params range start]]
    set re [::tcllsp::Offset $a $text [dict get $params range end]]
    set out {}
    set seen {}
    if {[KindWanted $only quickfix]} {
        foreach d $diags {
            if {![dict exists $d code] || ![regexp {^TCL[0-9]+$} [dict get $d code]]} {
                continue
            }
            set ds [::tcllsp::Offset $a $text [dict get $d range start]]
            set de [::tcllsp::Offset $a $text [dict get $d range end]]
            if {$ds > $re || $de < $rs} {
                continue
            }
            foreach act [QuickFixes $a $text $eol $uri $d $ds $de] {
                # Two diagnostics (an error and its hint) can lead to the same edit
                lassign $act sig json
                if {![dict exists $seen $sig]} {
                    dict set seen $sig 1
                    lappend out $json
                }
            }
        }
    }
    foreach act [SourceActions $a $text $eol $uri $only $rs $re] {
        lappend out [lindex $act 1]
    }
    return [::json::arr $out]
}

# ------------------------------------------------------------ quick fixes

proc ::tcllsp::codeactions::QuickFixes {a text eol uri d ds de} {
    set code [dict get $d code]
    set msg [expr {[dict exists $d message] ? [dict get $d message] : ""}]
    set out {}
    switch -- $code {
        TCL001 {
            if {[string match "*close-brace*" $msg]} {
                set e [FixBrace $a $text $eol $ds $msg]
                set t "Insert missing '\}'"
            } elseif {[string match "*close-bracket*" $msg]} {
                set e [FixEndOfLine $text $ds \]]
                set t "Insert missing ']'"
            } elseif {[string match "*close-quote*" $msg]} {
                set e [FixEndOfLine $text $ds \"]
                set t "Insert missing '\"'"
            } else {
                set e {}
            }
            if {$e ne ""} {
                lappend out [Action $a $uri $t quickfix [list $e] $d 1]
            }
        }
        TCL002 {
            set edits [FixExpr $text $ds $de]
            if {[llength $edits]} {
                lappend out [Action $a $uri "Wrap expression in braces" quickfix $edits $d 1]
            }
        }
        TCL004 {
            lappend out {*}[FixDeclare $a $text $eol $uri $d $ds $msg]
        }
        TCL005 {
            lappend out {*}[FixUnknown $a $text $eol $uri $d $ds $de $msg]
        }
    }
    set e [FixIgnore $a $text $eol $ds $code]
    if {$e ne ""} {
        lappend out [Action $a $uri "Ignore $code on this line" quickfix [list $e] $d]
    }
    return $out
}

# Insert "}" for the unclosed block starting at s (or the block its indentation points to).
proc ::tcllsp::codeactions::FixBrace {a text eol s msg} {
    set b $s
    if {![string match "*probably the one*" $msg]} {
        set h [::tcllsp::BraceHint $text $s]
        if {$h >= 0} {
            if {[::tcllsp::InComment $text $h]} {
                # The comment is to be changed: a close-brace would be a command.
                return {}
            }
            set b $h
        }
    }
    set starts [dict get $a lineStarts]
    set n [llength $starts]
    set bl [LineIndex $a $b]
    set ind [Indent [string range $text [lindex $starts $bl] [LineEndOf $text $b]]]
    set last $bl
    for {set l [expr {$bl + 1}]} {$l < $n} {incr l} {
        set line [string range $text [lindex $starts $l] [LineEndOf $text [lindex $starts $l]]-1]
        if {[string trim $line] eq ""} {
            continue
        }
        if {[string length [Indent $line]] <= [string length $ind] && [string index [string trimleft $line] 0] ne "\}"} {
            break
        }
        set last $l
    }
    set pos [LineEndOf $text [lindex $starts $last]]
    return [list $pos $pos "$eol$ind\}"]
}

# Insert ch at the end of the line holding s (trailing blanks excluded).
proc ::tcllsp::codeactions::FixEndOfLine {text s ch} {
    set e [LineEndOf $text $s]
    while {$e > $s + 1 && [string index $text [expr {$e - 1}]] in {" " "\t"}} {
        incr e -1
    }
    return [list $e $e $ch]
}

proc ::tcllsp::codeactions::FixExpr {text ds de} {
    set x [string range $text $ds [expr {$de - 1}]]
    set x [string trimright $x " \t"]
    if {$x eq "" || [regexp "\[\{\}\"\\\\\n\]" $x]} {
        return {}
    }
    if {[regexp {^\$(\{[^\}]*\}|[A-Za-z0-9_:]+)(\([^)]*\))?$} $x] || [regexp {^\[[^\]]*\]$} $x]} {
        return {}
    }
    set e [expr {$ds + [string length $x]}]
    return [list [list $ds $ds "\{"] [list $e $e "\}"]]
}

proc ::tcllsp::codeactions::FixDeclare {a text eol uri d ds msg} {
    if {![regexp {^variable "(.*)" is read} $msg -> var]} {
        return {}
    }
    set best {}
    set bestLen inf
    foreach sc [dict get $a scopes] {
        lassign $sc cs ce ns proc class
        if {$proc ne "" && $class eq "" && $cs <= $ds && $ds <= $ce && $ce - $cs < $bestLen
            && [string index $text [expr {$cs - 1}]] eq "\{"} {
            set best $sc
            set bestLen [expr {$ce - $cs}]
        }
    }
    if {$best eq ""} {
        return {}
    }
    lassign $best cs ce
    set starts [dict get $a lineStarts]
    set rest [string range $text $cs [LineEndOf $text $cs]-1]
    set out {}
    foreach kw {global variable} {
        if {[string trim $rest] eq "" || [string index [string trim $rest] 0] eq "#"} {
            set l0 [LineIndex $a $cs]
            set base [Indent [string range $text [lindex $starts $l0] [LineEndOf $text $cs]]]
            set ind "$base    "
            for {set l [expr {$l0 + 1}]} {$l < [llength $starts]} {incr l} {
                # The line holding the closing brace is not part of the body
                if {[lindex $starts $l] + [string length [Indent [string range $text [lindex $starts $l] end]]] >= $ce} {
                    break
                }
                set line [string range $text [lindex $starts $l] [LineEndOf $text [lindex $starts $l]]-1]
                if {[string trim $line] ne ""} {
                    set ind [Indent $line]
                    break
                }
            }
            set pos [LineEndOf $text $cs]
            set edit [list $pos $pos "$eol$ind$kw $var"]
        } else {
            set pos [expr {$cs + [string length [Indent $rest]]}]
            set edit [list $pos $pos "$kw $var; "]
        }
        lappend out [Action $a $uri "Declare $kw $var" quickfix [list $edit] $d]
    }
    return $out
}

proc ::tcllsp::codeactions::FixUnknown {a text eol uri d ds de msg} {
    if {![regexp {^unknown command "(.*)"} $msg -> name]} {
        set name [string range $text $ds [expr {$de - 1}]]
    }
    set out {}
    set pkg [PackageFor $name]
    if {$pkg ne "" && $pkg ni [dict get $a packages]} {
        lappend out [Action $a $uri "Add package require $pkg" quickfix \
                         [list [PackageInsert $text $eol $pkg]] $d]
    }
    set bare [string trimleft $name :]
    set limit [expr {[string length $bare] <= 4 ? 1 : 2}]
    set cands {}
    foreach c [Candidates $bare] {
        set dist [Levenshtein $bare $c]
        if {$dist > 0 && $dist <= $limit} {
            lappend cands [list $dist $c]
        }
    }
    set n 0
    foreach c [lsort -integer -index 0 [lsort -index 1 $cands]] {
        if {[incr n] > 3} {
            break
        }
        set new [lindex $c 1]
        if {[string match ::* $name]} {
            set new ::$new
        }
        lappend out [Action $a $uri "Replace with $new" quickfix [list [list $ds $de $new]] $d]
    }
    return $out
}

# Commands a typo may stand for: built-ins and procs/classes known to the workspace index.
proc ::tcllsp::codeactions::Candidates {bare} {
    set names [array names ::tcllsp::builtin]
    set qualified [expr {[string first :: $bare] >= 0}]
    foreach q [array names ::tcllsp::ProcIdx] {
        set q [string trimleft $q :]
        if {$qualified || [string first :: $q] < 0} {
            lappend names $q
        }
    }
    return [lsort -unique $names]
}

# {pos pos text} adding "package require pkg".
proc ::tcllsp::codeactions::PackageInsert {text eol pkg} {
    set line "package require $pkg"
    set last {}
    foreach l [PackageLines $text] {
        set last $l
    }
    if {$last ne ""} {
        set pos [lindex $last 2]
        return [list $pos $pos "$eol$line"]
    }
    # After the shebang and the leading comments/blank lines
    set len [string length $text]
    set pos 0
    set first 1
    while {$pos < $len} {
        set e [LineEndOf $text $pos]
        set t [string trim [string range $text $pos [expr {$e - 1}]]]
        if {$t ne "" && !($first && [string match #!* $t]) && [string index $t 0] ne "#"} {
            return [list $pos $pos "$line$eol"]
        }
        set first 0
        set pos [expr {$e + 1}]
    }
    if {$len == 0 || [string index $text end] eq "\n"} {
        return [list $len $len "$line$eol"]
    }
    return [list $len $len "$eol$line$eol"]
}

# Top-level (column 0) "package require" commands, continuation lines included:
# a list of {firstLine startOffset endOffset words singleLine}.
proc ::tcllsp::codeactions::PackageLines {text} {
    set out {}
    set len [string length $text]
    foreach m [regexp -all -indices -inline -line {^package[ \t]+require\y.*$} $text] {
        lassign $m s e
        set e [expr {$e + 1}]
        set single 1
        # backslash continuation
        while {[regexp {(^|[^\\])(\\\\)*\\$} [string range $text $s [expr {$e - 1}]]] && $e < $len} {
            set e [LineEndOf $text [expr {$e + 1}]]
            set single 0
        }
        set line [string range $text $s [expr {$e - 1}]]
        set words {}
        foreach w [regexp -all -inline {\S+} $line] {
            if {[string match #* $w] || [string match {;*} $w]} {
                break
            }
            lappend words $w
        }
        lappend out [list $s $s $e $words $single]
    }
    return $out
}

proc ::tcllsp::codeactions::FixIgnore {a text eol ds code} {
    set starts [dict get $a lineStarts]
    set l [LineIndex $a $ds]
    set ls [lindex $starts $l]
    set le [LineEndOf $text $ls]
    set line [string range $text $ls [expr {$le - 1}]]
    # Merge into an existing lint-ignore comment (this line, or the comment alone on the line above)
    set cands [list [list $ls $line]]
    if {$l > 0} {
        set pls [lindex $starts [expr {$l - 1}]]
        set prev [string range $text $pls [LineEndOf $text $pls]-1]
        if {[regexp {^[ \t]*#} $prev]} {
            lappend cands [list $pls $prev]
        }
    }
    foreach c $cands {
        lassign $c base ln
        if {[regexp -indices {#[ \t]*lint-ignore\y([^\n]*)} $ln -> grp]} {
            set codes [regexp -all -inline -indices {[A-Za-z0-9_]+} [string range $ln {*}$grp]]
            if {![llength $codes]} {
                return {}
            }
            set pos [expr {$base + [lindex $grp 0] + [lindex $codes end 1] + 1}]
            return [list $pos $pos " $code"]
        }
    }
    set t [string trim $line]
    if {$t eq "" || [string index $t 0] eq "#" || [string index $line end] eq "\\"} {
        return [list $ls $ls "[Indent $line]# lint-ignore $code$eol"]
    }
    return [list $le $le " ;# lint-ignore $code"]
}

# ------------------------------------------------------------ source actions

proc ::tcllsp::codeactions::SourceActions {a text eol uri only rs re} {
    set kinds {}
    foreach k {source.sortPackageRequire source.removeDuplicatePackageRequire} {
        if {[llength $only] ? [KindWanted $only $k] : 1} {
            lappend kinds $k
        }
    }
    if {![llength $kinds]} {
        return {}
    }
    set pl {}
    foreach p [PackageLines $text] {
        if {[lindex $p 4]} {
            lappend pl $p
        }
    }
    if {![llength $only]} {
        # Lightbulb: only when the cursor or selection touches a package require line
        set hit 0
        foreach p [PackageLines $text] {
            if {[lindex $p 1] <= $re && [lindex $p 2] >= $rs} {
                set hit 1
            }
        }
        if {!$hit} {
            return {}
        }
    }
    set out {}
    foreach k $kinds {
        if {$k eq "source.sortPackageRequire"} {
            set edits [SortEdits $text $eol $pl]
            set title "Sort package require"
        } else {
            set edits [DuplicateEdits $text $pl]
            set title "Remove duplicate package require"
        }
        if {[llength $edits]} {
            lappend out [Action $a $uri $title $k $edits]
        }
    }
    return $out
}

proc ::tcllsp::codeactions::PackageName {words} {
    foreach w [lrange $words 2 end] {
        if {![string match -* $w]} {
            return $w
        }
    }
    return {}
}

# Runs of consecutive single-line commands (one line break between them).
proc ::tcllsp::codeactions::Runs {text pl} {
    set runs {}
    set cur {}
    foreach p $pl {
        if {[llength $cur] && [lindex $cur end 2] + 1 == [lindex $p 1]} {
            lappend cur $p
        } else {
            if {[llength $cur]} {
                lappend runs $cur
            }
            set cur [list $p]
        }
    }
    if {[llength $cur]} {
        lappend runs $cur
    }
    return $runs
}

proc ::tcllsp::codeactions::SortEdits {text eol pl} {
    set edits {}
    foreach run [Runs $text $pl] {
        if {[llength $run] < 2} {
            continue
        }
        set items {}
        foreach p $run {
            set line [string range $text [lindex $p 1] [expr {[lindex $p 2] - 1}]]
            lappend items [list [string tolower [PackageName [lindex $p 3]]] $line]
        }
        set sorted [lsort -dictionary -index 0 [lsort -dictionary -index 1 $items]]
        if {$sorted eq $items} {
            continue
        }
        set lines {}
        foreach i $sorted {
            lappend lines [lindex $i 1]
        }
        lappend edits [list [lindex $run 0 1] [lindex $run end 2] [join $lines $eol]]
    }
    return $edits
}

proc ::tcllsp::codeactions::DuplicateEdits {text pl} {
    set seen {}
    set edits {}
    set len [string length $text]
    foreach p $pl {
        set k [join [lindex $p 3] " "]
        if {[dict exists $seen $k]} {
            lappend edits [list [lindex $p 1] [expr {min([lindex $p 2] + 1, $len)}] ""]
        }
        dict set seen $k 1
    }
    return $edits
}
