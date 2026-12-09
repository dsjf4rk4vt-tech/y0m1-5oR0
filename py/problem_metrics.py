"""
問題(項のリスト)から、作問条件の判定や記録・分析に使える「指標」を測る、純粋な計算ロジック。

このファイルはTkinter(画面表示)にも、問題生成(problem_generator.py)にも依存しない。
「符号付きの項のリストを渡すと、繰り上がり回数・負になる回数・答えなどを返す」
という計算だけを行う。

problem_generator.pyは、ここで測った指標が目標条件に合っているかで
作った問題を採用するかを決める。記録(records_store.py)側も、
同じ関数で測った値をそのまま保存・表示に使える。

termsの形: 符号付き整数のリスト。例: [123,-45,6789]
(区切り線や合計は含めない。problem_generator.generate_problems()の戻り値を
 渡したいときは、整数だけを取り出して、末尾の合計を除く)
"""


def split_digits_reversed(number):
    """整数の各桁を、下の桁(1の位)から順に並べたリストで返す。
    例: 1230 -> [0,3,2,1]。符号は無視する(絶対値の桁を返す)。"""
    return [int(ch) for ch in str(abs(number))[::-1]]


def count_column_carries(running_total,term):
    """「途中までの合計」に「次の項」を加減するときの、繰り上がり・繰り下がりの回数を数える。

    戻り値: (繰り上がりの回数, 繰り下がりの回数)

    数え方は「桁ペア方式」。同じ位どうしの数だけを見て、前の桁からの繰り上がり・
    繰り下がりの影響(連鎖)は考えない。たとえば:
        303+248 -> 一の位が 3+8=11 で1回。他の位は10未満 -> 1回
        395+65  -> 一の位 5+5=10、十の位 9+6=15 で2回
        99+1    -> 一の位 9+1=10 の1回だけ(十の位は 9+0 なので数えない)

    符号の扱い:
        同じ符号どうしを加える(正+正、負+負)  -> 絶対値の足し算。位ごとの和が10以上なら繰り上がり
        違う符号を加える(正+負、負+正)        -> 絶対値の引き算(大きい方 − 小さい方)。
                                                  大きい方の位の数が小さい方より小さければ繰り下がり
    途中の合計または項が0のときは、どちらも0回。
    """
    if running_total==0 or term==0:
        return 0,0

    running_digits=split_digits_reversed(running_total)
    term_digits=split_digits_reversed(term)
    has_same_sign=(running_total>0)==(term>0)

    if has_same_sign:
        #zip()は短い方に合わせて止まる。長い方の余った桁は相手が0なので、繰り上がりは起きない
        carry_count=0
        for running_digit,term_digit in zip(running_digits,term_digits):
            if running_digit+term_digit>=10:
                carry_count+=1
        return carry_count,0

    if abs(running_total)>=abs(term):
        larger_digits,smaller_digits=running_digits,term_digits
    else:
        larger_digits,smaller_digits=term_digits,running_digits

    borrow_count=0
    for larger_digit,smaller_digit in zip(larger_digits,smaller_digits):
        if larger_digit<smaller_digit:
            borrow_count+=1
    return 0,borrow_count


def analyze_problem(terms):
    """1問ぶん(符号付きの項のリスト)を分析して、指標の辞書を返す。

    戻り値のキー:
        term_count            項の数
        digit_lengths         各項の桁数のリスト
        negative_term_count   引き算の項の数
        negative_ratio_percent 引き算の項の割合(%)
        running_totals        各項を足した後の合計の推移(最初の項だけの時点から最後まで)
        negative_steps        途中経過がマイナスだった時点の数(最初の項の時点も含む)
        ever_negative         一度でもマイナスになったか
        negative_crossings    正(0を含む)からマイナスへ変わった回数
        final_total           最終的な答え
        carry_count           繰り上がりの回数(全ステップの合計)
        borrow_count          繰り下がりの回数(全ステップの合計)
        carry_borrow_total    繰り上がり+繰り下がり
        digit_counts          0〜9の各数字が、全項で何回出てきたか({"0":回数,...})
    """
    running_totals=[]
    running_total=0
    for term in terms:
        running_total+=term
        running_totals.append(running_total)

    negative_steps=0
    negative_crossings=0
    for step_index,total_at_step in enumerate(running_totals):
        if total_at_step<0:
            negative_steps+=1
            #最初の項の時点でマイナスの場合は「変わった」ではないので数えない
            if step_index>0 and running_totals[step_index-1]>=0:
                negative_crossings+=1

    carry_count=0
    borrow_count=0
    for step_index in range(1,len(terms)):
        carries,borrows=count_column_carries(running_totals[step_index-1],terms[step_index])
        carry_count+=carries
        borrow_count+=borrows

    digit_counts={str(d):0 for d in range(10)}
    for term in terms:
        for ch in str(abs(term)):
            digit_counts[ch]+=1

    negative_term_count=sum(1 for term in terms if term<0)

    return {
        "term_count":len(terms),
        "digit_lengths":[len(str(abs(term))) for term in terms],
        "negative_term_count":negative_term_count,
        "negative_ratio_percent":100*negative_term_count/len(terms) if terms else 0,
        "running_totals":running_totals,
        "negative_steps":negative_steps,
        "ever_negative":negative_steps>0,
        "negative_crossings":negative_crossings,
        "final_total":running_total,
        "carry_count":carry_count,
        "borrow_count":borrow_count,
        "carry_borrow_total":carry_count+borrow_count,
        "digit_counts":digit_counts,
    }
