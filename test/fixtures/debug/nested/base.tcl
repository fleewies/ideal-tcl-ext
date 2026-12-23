oo::class create Base {
    method run {} {
        set p 1
        my Deep
        set q 2
    }
    method Deep {} {
        set d 1
        set d2 2
    }
    method Helper {} {
        set g 1
        my Deep
        set g2 2
    }
}
